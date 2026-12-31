import { Prisma } from '@prisma/client';
import { prisma } from '../db/prismaClient';
import { logger } from '../utils/logger';
import { sanitizeText } from './searchIndexService';

const BM25_LIMIT = 1000;
const TRIGRAM_LIMIT = 200;
// Caption, then the tag name, then the author, then the full article or thread, quoted text, media, and linked text.
// The author sits well below the caption. An exact tag is a separate tier above this list.
const CAPTION_BOOST = 8;
const TAG_BOOST = 6;
const AUTHOR_BOOST = 4;
const LONG_TEXT_BOOST = 3;
const QUOTE_BOOST = 3;
const MEDIA_BOOST = 2;
const LINK_BOOST = 1;

export type MatchKind = 'caption' | 'author' | 'tags' | 'longText' | 'media' | 'quote' | 'link' | 'url';

export type SearchHit = {
  bookmarkId: string;
  score: number;
  snippet: string | null;
  matchKind: MatchKind;
};

export type SearchFilters = {
  source?: string;
  tagSlugs?: string[];
  untagged?: boolean;
};

type RankedHit = {
  bookmarkId: string;
  snippet: string | null;
  matchKind: MatchKind;
};

function decodeHtml(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function plainSnippet(value: string | null | undefined): string | null {
  if (!value) return null;
  const plain = decodeHtml(value)
    .replace(/<\/?b>/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  return plain || null;
}

function likeContains(value: string): string {
  return `%${value.replace(/[\\%_]/g, '\\$&')}%`;
}

function isUrlQuery(query: string): boolean {
  if (/\s/.test(query)) return false;
  return /:\/\//.test(query) || /[^\s]+\.[a-z]{2,}(?:[/:?#]|$)/i.test(query);
}

function filterSql(filters: SearchFilters): Prisma.Sql {
  const parts: Prisma.Sql[] = [
    Prisma.sql`AND EXISTS (
      SELECT 1 FROM "Bookmark" b
      WHERE b.id = s."bookmarkId"
        AND b."deletedAt" IS NULL
        AND b."savedDirectly" = true
    )`,
  ];
  if (filters.source) {
    parts.push(Prisma.sql`AND s.source = ${filters.source}`);
  }
  if (filters.untagged) {
    parts.push(Prisma.sql`AND NOT EXISTS (
      SELECT 1 FROM "BookmarkTag" bt WHERE bt."bookmarkId" = s."bookmarkId"
    )`);
  } else if (filters.tagSlugs && filters.tagSlugs.length > 0) {
    parts.push(Prisma.sql`AND EXISTS (
      SELECT 1 FROM "BookmarkTag" bt
      JOIN "Tag" t ON t.id = bt."tagId"
      WHERE bt."bookmarkId" = s."bookmarkId"
        AND t.slug IN (${Prisma.join(filters.tagSlugs)})
    )`);
  }
  return Prisma.join(parts, ' ');
}

type Bm25Row = {
  bookmarkId: string;
  caption_snip: string | null;
  author_snip: string | null;
  tags_snip: string | null;
  long_snip: string | null;
  quote_snip: string | null;
  media_snip: string | null;
  link_snip: string | null;
};

async function bm25Arm(query: string, filters: Prisma.Sql): Promise<RankedHit[]> {
  const rows = await prisma.$queryRaw<Bm25Row[]>`
    SELECT s."bookmarkId",
      NULLIF(pdb.snippet(s.caption), '') AS caption_snip,
      NULLIF(pdb.snippet(s.author), '') AS author_snip,
      NULLIF(pdb.snippet(s.tags), '') AS tags_snip,
      NULLIF(pdb.snippet(s."longText"), '') AS long_snip,
      NULLIF(pdb.snippet(s."quoteText"), '') AS quote_snip,
      NULLIF(pdb.snippet(s."mediaText"), '') AS media_snip,
      NULLIF(pdb.snippet(s."linkText"), '') AS link_snip
    FROM "BookmarkSearch" s
    WHERE (
      s.caption ||| ${query}::pdb.boost(${Prisma.raw(String(CAPTION_BOOST))})
      OR s.tags ||| ${query}::pdb.boost(${Prisma.raw(String(TAG_BOOST))})
      OR s.author ||| ${query}::pdb.boost(${Prisma.raw(String(AUTHOR_BOOST))})
      OR s."longText" ||| ${query}::pdb.boost(${Prisma.raw(String(LONG_TEXT_BOOST))})
      OR s."quoteText" ||| ${query}::pdb.boost(${Prisma.raw(String(QUOTE_BOOST))})
      OR s."mediaText" ||| ${query}::pdb.boost(${Prisma.raw(String(MEDIA_BOOST))})
      OR s."linkText" ||| ${query}::pdb.boost(${Prisma.raw(String(LINK_BOOST))})
    )
    ${filters}
    ORDER BY pdb.score(s."bookmarkId") DESC, s."bookmarkId"
    LIMIT ${BM25_LIMIT}
  `;

  return rows.map((row) => {
    const fields: Array<[MatchKind, string | null]> = [
      ['caption', row.caption_snip],
      ['tags', row.tags_snip],
      ['author', row.author_snip],
      ['longText', row.long_snip],
      ['quote', row.quote_snip],
      ['media', row.media_snip],
      ['link', row.link_snip],
    ];
    const winner = fields.find(([, snippet]) => plainSnippet(snippet));
    return {
      bookmarkId: row.bookmarkId,
      matchKind: winner?.[0] ?? 'caption',
      snippet: plainSnippet(winner?.[1] ?? null),
    };
  });
}

type TrigramRow = {
  bookmarkId: string;
  snippet: string | null;
  url_hit: boolean;
  author_hit: boolean;
  caption_hit: boolean;
  tags_hit: boolean;
  long_hit: boolean;
  quote_hit: boolean;
  media_hit: boolean;
  link_hit: boolean;
};

async function trigramArm(query: string, filters: Prisma.Sql): Promise<RankedHit[]> {
  const pattern = likeContains(query);
  const rows = await prisma.$queryRaw<TrigramRow[]>`
    SELECT s."bookmarkId",
      CASE
        WHEN position(lower(${query}) in lower(s."searchText")) > 0 THEN
          substring(
            s."searchText"
            from greatest(1, position(lower(${query}) in lower(s."searchText")) - 60)
            for 180
          )
        ELSE NULL
      END AS snippet,
      (s.url ILIKE ${pattern} ESCAPE '\\') AS url_hit,
      (s.author ILIKE ${pattern} ESCAPE '\\') AS author_hit,
      (s.caption ILIKE ${pattern} ESCAPE '\\') AS caption_hit,
      (s.tags ILIKE ${pattern} ESCAPE '\\') AS tags_hit,
      (s."longText" ILIKE ${pattern} ESCAPE '\\') AS long_hit,
      (s."quoteText" ILIKE ${pattern} ESCAPE '\\') AS quote_hit,
      (s."mediaText" ILIKE ${pattern} ESCAPE '\\') AS media_hit,
      (s."linkText" ILIKE ${pattern} ESCAPE '\\') AS link_hit
    FROM "BookmarkSearch" s
    WHERE (
      s."searchText" ILIKE ${pattern} ESCAPE '\\'
      OR s.url ILIKE ${pattern} ESCAPE '\\'
      OR s.author ILIKE ${pattern} ESCAPE '\\'
    )
    ${filters}
    ORDER BY similarity(s."searchText", ${query}) DESC, s."bookmarkId"
    LIMIT ${TRIGRAM_LIMIT}
  `;

  const looksLikeUrl = /[/:]/.test(query) || query.startsWith('@') || /\w\.\w/.test(query);
  return rows.map((row) => {
    let matchKind: MatchKind = 'caption';
    if (looksLikeUrl && row.url_hit) matchKind = 'url';
    else if (looksLikeUrl && row.author_hit) matchKind = 'author';
    else if (row.caption_hit) matchKind = 'caption';
    else if (row.author_hit) matchKind = 'author';
    else if (row.tags_hit) matchKind = 'tags';
    else if (row.long_hit) matchKind = 'longText';
    else if (row.quote_hit) matchKind = 'quote';
    else if (row.media_hit) matchKind = 'media';
    else if (row.link_hit) matchKind = 'link';
    else if (row.url_hit) matchKind = 'url';
    return {
      bookmarkId: row.bookmarkId,
      matchKind,
      snippet: plainSnippet(row.snippet),
    };
  });
}

/** Bookmarks whose stored URL contains the fragment, tightest coverage first. */
async function urlFragmentArm(query: string, filters: Prisma.Sql): Promise<RankedHit[]> {
  const pattern = likeContains(query);
  const rows = await prisma.$queryRaw<{ bookmarkId: string; url: string }[]>`
    SELECT s."bookmarkId", s.url
    FROM "BookmarkSearch" s
    WHERE s.url ILIKE ${pattern} ESCAPE '\\'
    ${filters}
    ORDER BY length(${query})::float8 / GREATEST(length(s.url), 1) DESC, s."bookmarkId"
    LIMIT ${TRIGRAM_LIMIT}
  `;

  return rows.map((row) => ({
    bookmarkId: row.bookmarkId,
    matchKind: 'url' as const,
    snippet: plainSnippet(row.url),
  }));
}

/** Saved bookmarks whose tag name or slug is the whole query. The stemmer does not decide membership. */
async function exactTagMembers(query: string, filters: Prisma.Sql): Promise<Map<string, string>> {
  const rows = await prisma.$queryRaw<{ bookmarkId: string; label: string }[]>`
    SELECT s."bookmarkId", t.name AS label
    FROM "BookmarkSearch" s
    JOIN "BookmarkTag" bt ON bt."bookmarkId" = s."bookmarkId"
    JOIN "Tag" t ON t.id = bt."tagId"
    WHERE (lower(t.name) = lower(${query}) OR lower(t.slug) = lower(${query}))
    ${filters}
  `;
  const members = new Map<string, string>();
  for (const row of rows) {
    if (!members.has(row.bookmarkId)) members.set(row.bookmarkId, row.label);
  }
  return members;
}

/** Exact tag matches stay in BM25 order and lead. Other word hits follow. */
function tagTier(hits: RankedHit[], members: Map<string, string>): RankedHit[] {
  if (members.size === 0) return hits;
  const tagged: RankedHit[] = [];
  const rest: RankedHit[] = [];
  const seen = new Set<string>();
  for (const hit of hits) {
    if (members.has(hit.bookmarkId)) tagged.push(hit);
    else rest.push(hit);
    seen.add(hit.bookmarkId);
  }
  const missing = [...members.entries()]
    .filter(([bookmarkId]) => !seen.has(bookmarkId))
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([bookmarkId, label]) => ({
      bookmarkId,
      matchKind: 'tags' as const,
      snippet: label,
    }));
  return [...tagged, ...missing, ...rest];
}

function withScores(hits: RankedHit[]): SearchHit[] {
  const seen = new Set<string>();
  const ordered: RankedHit[] = [];
  for (const hit of hits) {
    if (seen.has(hit.bookmarkId)) continue;
    seen.add(hit.bookmarkId);
    ordered.push(hit);
  }
  return ordered.map((hit, index) => ({
    bookmarkId: hit.bookmarkId,
    snippet: hit.snippet,
    matchKind: hit.matchKind,
    score: ordered.length - index,
  }));
}

export async function searchBookmarks(query: string, filters: SearchFilters = {}): Promise<SearchHit[]> {
  const q = sanitizeText(query).trim().slice(0, 500);
  if (!q) return [];

  const sqlFilters = filterSql(filters);

  // A URL fragment is not a word lookup. Return only bookmarks whose URL contains it.
  if (isUrlQuery(q)) {
    try {
      return withScores(await urlFragmentArm(q, sqlFilters));
    } catch (error) {
      logger.warn('URL search failed', { error });
      return [];
    }
  }

  let bm25: RankedHit[] = [];
  try {
    bm25 = await bm25Arm(q, sqlFilters);
  } catch (error) {
    logger.warn('BM25 search failed', { error });
  }

  let members = new Map<string, string>();
  try {
    members = await exactTagMembers(q, sqlFilters);
  } catch (error) {
    logger.warn('Tag lookup failed', { error });
  }

  if (bm25.length > 0 || members.size > 0) {
    return withScores(tagTier(bm25, members));
  }

  // The word index missed. A URL that contains the token is the whole result.
  try {
    const urls = await urlFragmentArm(q, sqlFilters);
    if (urls.length > 0) return withScores(urls);
  } catch (error) {
    logger.warn('URL search failed', { error });
  }

  try {
    return withScores(await trigramArm(q, sqlFilters));
  } catch (error) {
    logger.warn('Trigram search failed', { error });
    return [];
  }
}
