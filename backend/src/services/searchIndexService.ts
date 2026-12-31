import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { prisma } from '../db/prismaClient';
import { logger } from '../utils/logger';
import { embedPassages, vectorLiteral } from './embeddingService';

const CHUNK_SIZE = 1200;
const CHUNK_OVERLAP = 200;
const SINGLE_CHUNK_LIMIT = 1500;

export type SearchChunkKind = 'caption' | 'longText' | 'media' | 'quote' | 'link';

type DesiredChunk = {
  kind: SearchChunkKind;
  sourceId: string;
  text: string;
};

type IndexedBookmark = {
  id: string;
  source: string;
  url: string | null;
  content: string | null;
  longText: string | null;
  author: string | null;
  savedDirectly: boolean;
  deletedAt: Date | null;
  tags: Array<{ tag: { name: string; description: string | null } }>;
  media: Array<{ id: string; text: string | null }>;
  referencesFrom: Array<{
    kind: string;
    toBookmark: {
      id: string;
      author: string | null;
      content: string | null;
      longText: string | null;
      media: Array<{ text: string | null }>;
    };
  }>;
};

/** Postgres text and Prisma's JSON parameters reject nulls and unpaired surrogates. */
export function sanitizeText(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0) continue;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value[i] + value[i + 1];
        i += 1;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    out += value[i];
  }
  return out;
}

function codePointStart(text: string, index: number): number {
  if (index <= 0) return 0;
  if (index >= text.length) return text.length;
  const code = text.charCodeAt(index);
  return code >= 0xdc00 && code <= 0xdfff ? index - 1 : index;
}

function codePointEnd(text: string, index: number): number {
  if (index <= 0) return 0;
  if (index >= text.length) return text.length;
  const code = text.charCodeAt(index);
  return code >= 0xdc00 && code <= 0xdfff ? index + 1 : index;
}

export function chunkText(text: string): string[] {
  const cleaned = sanitizeText(text).trim();
  if (!cleaned) return [];
  if (cleaned.length <= SINGLE_CHUNK_LIMIT) return [cleaned];

  const chunks: string[] = [];
  let start = 0;
  while (start < cleaned.length) {
    let end = Math.min(cleaned.length, start + CHUNK_SIZE);
    if (end < cleaned.length) {
      const newline = cleaned.lastIndexOf('\n', end);
      if (newline > start + 400) end = newline;
    }
    end = codePointEnd(cleaned, end);
    const piece = sanitizeText(cleaned.slice(start, end)).trim();
    if (piece) chunks.push(piece);
    if (end >= cleaned.length) break;
    const next = codePointStart(cleaned, end - CHUNK_OVERLAP);
    start = next > start ? next : end;
  }
  return chunks;
}

function joinParts(parts: Array<string | null | undefined>): string {
  return parts
    .map((part) => sanitizeText(part ?? '').trim())
    .filter(Boolean)
    .join('\n\n');
}

/** A quoted or linked post's long text already holds its caption, so it stands in for it. */
function referenceText(bookmark: IndexedBookmark['referencesFrom'][number]['toBookmark']): string {
  return joinParts([
    bookmark.author,
    bookmark.longText ?? bookmark.content,
    ...bookmark.media.map((item) => item.text),
  ]);
}

function pushChunks(chunks: DesiredChunk[], kind: SearchChunkKind, sourceId: string, text: string) {
  for (const piece of chunkText(text)) {
    chunks.push({ kind, sourceId, text: piece });
  }
}

function buildChunks(bookmark: IndexedBookmark): DesiredChunk[] {
  const chunks: DesiredChunk[] = [];
  pushChunks(chunks, 'caption', bookmark.id, joinParts([bookmark.author, bookmark.content]));
  if (bookmark.longText) pushChunks(chunks, 'longText', bookmark.id, bookmark.longText);
  for (const item of bookmark.media) {
    if (item.text) pushChunks(chunks, 'media', item.id, item.text);
  }
  for (const reference of bookmark.referencesFrom) {
    const kind: SearchChunkKind = reference.kind === 'quote' ? 'quote' : 'link';
    pushChunks(chunks, kind, reference.toBookmark.id, referenceText(reference.toBookmark));
  }
  return chunks;
}

async function loadBookmark(id: string): Promise<IndexedBookmark | null> {
  return prisma.bookmark.findUnique({
    where: { id },
    include: {
      tags: { include: { tag: true } },
      media: { orderBy: { position: 'asc' } },
      referencesFrom: {
        where: { toBookmark: { deletedAt: null } },
        include: { toBookmark: { include: { media: { orderBy: { position: 'asc' } } } } },
      },
    },
  });
}

async function referencerIds(id: string): Promise<string[]> {
  const refs = await prisma.bookmarkReference.findMany({
    where: { toBookmarkId: id, fromBookmark: { savedDirectly: true, deletedAt: null } },
    select: { fromBookmarkId: true },
  });
  return refs.map((ref) => ref.fromBookmarkId);
}

async function markDirty(ids: string[]): Promise<void> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return;
  await prisma.$executeRaw`
    UPDATE "Bookmark" SET "searchDirty" = true WHERE id IN (${Prisma.join(unique)})
  `;
}

async function markClean(id: string): Promise<void> {
  await prisma.$executeRaw`
    UPDATE "Bookmark" SET "searchDirty" = false WHERE id = ${id}
  `;
}

async function embedMissingChunks(bookmarkId: string): Promise<void> {
  const rows = await prisma.$queryRaw<Array<{ id: string; text: string }>>`
    SELECT id, text
    FROM "BookmarkSearchChunk"
    WHERE "bookmarkId" = ${bookmarkId} AND embedding IS NULL
  `;
  if (rows.length === 0) return;

  const vectors = await embedPassages(rows.map((row) => row.text));
  if (vectors.length !== rows.length) {
    throw new Error(`Embedding count mismatch for bookmark ${bookmarkId}`);
  }
  for (let i = 0; i < rows.length; i++) {
    const literal = vectorLiteral(vectors[i]);
    await prisma.$executeRaw`
      UPDATE "BookmarkSearchChunk"
      SET embedding = ${literal}::vector
      WHERE id = ${rows[i].id}
    `;
  }
}

/**
 * Rebuild one bookmark's search row and chunks.
 * Quote-only and deleted bookmarks are removed from the index.
 * Unchanged chunk text keeps its embedding.
 */
export async function reindexBookmark(id: string): Promise<void> {
  const bookmark = await loadBookmark(id);
  if (!bookmark) return;

  if (!bookmark.savedDirectly || bookmark.deletedAt) {
    await prisma.bookmarkSearch.deleteMany({ where: { bookmarkId: id } });
    await markClean(id);
    return;
  }

  const quotes = bookmark.referencesFrom.filter((reference) => reference.kind === 'quote');
  const links = bookmark.referencesFrom.filter((reference) => reference.kind !== 'quote');
  const document = {
    source: bookmark.source,
    caption: sanitizeText(bookmark.content ?? '').trim(),
    longText: sanitizeText(bookmark.longText ?? '').trim(),
    author: sanitizeText(bookmark.author ?? '').trim(),
    // Names only. A description is the tag's definition, and copying it onto every member makes those words match the whole tag.
    tags: joinParts(bookmark.tags.map((link) => link.tag.name)),
    mediaText: joinParts(bookmark.media.map((item) => item.text)),
    quoteText: joinParts(quotes.map((reference) => referenceText(reference.toBookmark))),
    linkText: joinParts(links.map((reference) => referenceText(reference.toBookmark))),
    url: sanitizeText(bookmark.url ?? '').trim(),
    searchText: '',
  };
  document.searchText = joinParts([
    document.caption,
    document.longText,
    document.author,
    document.tags,
    document.mediaText,
    document.quoteText,
    document.linkText,
    document.url,
  ]);
  const chunks = buildChunks(bookmark);

  await prisma.$transaction(
    async (tx) => {
      const existing = await tx.$queryRaw<
        Array<{ kind: string; sourceId: string; text: string; embedding: string }>
      >`
        SELECT kind, "sourceId", text, embedding::text AS embedding
        FROM "BookmarkSearchChunk"
        WHERE "bookmarkId" = ${id} AND embedding IS NOT NULL
      `;
      const saved = new Map(
        existing.map((row) => [`${row.kind}\u0000${row.sourceId}\u0000${row.text}`, row.embedding])
      );

      await tx.bookmarkSearch.upsert({
        where: { bookmarkId: id },
        create: { bookmarkId: id, ...document },
        update: document,
      });
      await tx.bookmarkSearchChunk.deleteMany({ where: { bookmarkId: id } });

      for (const chunk of chunks) {
        const chunkId = randomUUID();
        const embedding = saved.get(`${chunk.kind}\u0000${chunk.sourceId}\u0000${chunk.text}`) ?? null;
        if (embedding) {
          await tx.$executeRaw`
            INSERT INTO "BookmarkSearchChunk" (id, "bookmarkId", kind, "sourceId", text, embedding)
            VALUES (${chunkId}, ${id}, ${chunk.kind}, ${chunk.sourceId}, ${chunk.text}, ${embedding}::vector)
          `;
        } else {
          await tx.$executeRaw`
            INSERT INTO "BookmarkSearchChunk" (id, "bookmarkId", kind, "sourceId", text)
            VALUES (${chunkId}, ${id}, ${chunk.kind}, ${chunk.sourceId}, ${chunk.text})
          `;
        }
      }
    },
    { timeout: 30_000 }
  );

  await embedMissingChunks(id);
  await markClean(id);
}

export async function reindexBookmarkSafely(id: string): Promise<void> {
  try {
    await reindexBookmark(id);
  } catch (error) {
    logger.error('Search reindex failed', { id, error });
    await markDirty([id]);
  }
}

export async function reindexBookmarkAndReferencersSafely(id: string): Promise<void> {
  const parents = await referencerIds(id);
  try {
    await reindexBookmark(id);
    for (const parentId of parents) await reindexBookmark(parentId);
  } catch (error) {
    logger.error('Search reindex failed', { id, error });
    await markDirty([id, ...parents]);
  }
}

export async function reindexBookmarksSafely(ids: string[]): Promise<void> {
  const failed: string[] = [];
  for (const id of [...new Set(ids)]) {
    try {
      await reindexBookmark(id);
    } catch (error) {
      logger.error('Search reindex failed', { id, error });
      failed.push(id);
    }
  }
  await markDirty(failed);
}
