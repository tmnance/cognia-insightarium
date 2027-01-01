import { prisma } from '../db/prismaClient';
import { logger } from '../utils/logger';
import { MediaRequestError, inlineImageRefs, recordLookupOutcome, storeInlineImages } from './bookmarkMediaService';
import { reindexBookmarkAndReferencersSafely } from './searchIndexService';

const MAX_LONG_TEXT = 400_000;
const LOOKUP_DELAY_MS = 2_000;
const DEFAULT_BATCH = 50;

export type LongTextSource = 'article' | 'thread';

interface DraftStyleRange {
  offset: number;
  length: number;
  style?: string;
}

interface DraftEntityRange {
  offset: number;
  length: number;
  key: number | string;
}

interface DraftBlock {
  type?: string;
  text?: string;
  inlineStyleRanges?: DraftStyleRange[];
  entityRanges?: DraftEntityRange[];
}

interface DraftEntity {
  type?: string;
  data?: {
    url?: string;
    markdown?: string;
    tweetId?: string;
    mediaItems?: Array<{ mediaId?: string }>;
  };
}

export interface FxArticle {
  title?: string;
  content?: {
    blocks?: DraftBlock[];
    entityMap?: Array<{ key: string | number; value: DraftEntity }> | Record<string, DraftEntity>;
  };
  media_entities?: Array<{
    media_id?: string;
    media_info?: { original_img_url?: string };
  }>;
}

export interface FxThreadPost {
  id?: string | number;
  text?: string;
  raw_text?: { text?: string } | string;
  article?: FxArticle | null;
  media?: { all?: Array<{ type?: string; url?: string }> };
}

export interface LongTextResult {
  longText: string | null;
  longTextSource: LongTextSource | null;
  unavailable: 'not_found' | 'private' | null;
}

export interface MissingLongTextResult {
  examined: number;
  articles: number;
  threads: number;
  none: number;
  unavailable: number;
  /** Bookmarks still to look up, plus bookmarks whose inline images are not stored yet. */
  remaining: number;
  /** Images inside articles and threads that this run downloaded or could not download. */
  inlineImages: { downloaded: number; failed: number };
  /** Set when the lookup service refused a request and the run stopped early. The caller waits before the next run. */
  stopped: 'throttled' | null;
  errors: Array<{ bookmarkId: string; error: string }>;
}

type Marker = { open: string; close: string };

function entityLookup(article: FxArticle): Map<string, DraftEntity> {
  const map = new Map<string, DraftEntity>();
  const raw = article.content?.entityMap;
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (entry?.value) map.set(String(entry.key), entry.value);
    }
  } else if (raw && typeof raw === 'object') {
    for (const [key, value] of Object.entries(raw)) map.set(key, value);
  }
  return map;
}

/** Split a range at line breaks and trim each piece, so a marker never wraps a newline or a space. */
function lineSegments(text: string, offset: number, length: number): Array<[number, number]> {
  const segments: Array<[number, number]> = [];
  const end = Math.min(text.length, offset + length);
  let start = Math.max(0, offset);
  while (start < end) {
    let stop = text.indexOf('\n', start);
    if (stop === -1 || stop > end) stop = end;
    let from = start;
    let to = stop;
    while (from < to && /\s/.test(text[from])) from += 1;
    while (to > from && /\s/.test(text[to - 1])) to -= 1;
    if (to > from) segments.push([from, to]);
    start = stop + 1;
  }
  return segments;
}

function inlineMarkdown(block: DraftBlock, entities: Map<string, DraftEntity>, options: { styles: boolean }): string {
  const text = block.text ?? '';
  const ranges: Array<{ from: number; to: number; marker: Marker }> = [];
  const add = (offset: number, length: number, marker: Marker) => {
    for (const [from, to] of lineSegments(text, offset, length)) ranges.push({ from, to, marker });
  };

  if (options.styles) {
    for (const range of block.inlineStyleRanges ?? []) {
      const style = (range.style || '').toLowerCase();
      if (style === 'bold') add(range.offset, range.length, { open: '**', close: '**' });
      else if (style === 'italic') add(range.offset, range.length, { open: '*', close: '*' });
    }
  }
  for (const range of block.entityRanges ?? []) {
    const entity = entities.get(String(range.key));
    const url = entity?.type === 'LINK' ? entity.data?.url : null;
    if (url) add(range.offset, range.length, { open: '[', close: `](${url})` });
  }
  if (ranges.length === 0) return text;

  // Longer ranges open first and close last, so markers that share an edge stay nested.
  ranges.sort((a, b) => a.from - b.from || b.to - a.to);
  const opens = new Map<number, string[]>();
  const closes = new Map<number, string[]>();
  for (const range of ranges) {
    opens.set(range.from, [...(opens.get(range.from) ?? []), range.marker.open]);
    closes.set(range.to, [range.marker.close, ...(closes.get(range.to) ?? [])]);
  }
  let out = '';
  for (let index = 0; index <= text.length; index++) {
    out += (closes.get(index) ?? []).join('');
    out += (opens.get(index) ?? []).join('');
    if (index < text.length) out += text[index];
  }
  return out;
}

function atomicMarkdown(block: DraftBlock, entities: Map<string, DraftEntity>, imageUrls: Map<string, string>): string {
  const lines: string[] = [];
  for (const range of block.entityRanges ?? []) {
    const entity = entities.get(String(range.key));
    if (!entity) continue;
    if (entity.type === 'DIVIDER') lines.push('---');
    else if (entity.type === 'MARKDOWN' && entity.data?.markdown) lines.push(entity.data.markdown.trim());
    else if (entity.type === 'TWEET' && entity.data?.tweetId) lines.push(`https://x.com/i/status/${entity.data.tweetId}`);
    else if (entity.type === 'MEDIA') {
      for (const item of entity.data?.mediaItems ?? []) {
        const url = item.mediaId ? imageUrls.get(item.mediaId) : null;
        if (url) lines.push(`![image](${url})`);
      }
    }
  }
  return lines.join('\n\n');
}

/** An X article's blocks as Markdown, under its title. */
export function articleToMarkdown(article: FxArticle): string | null {
  const blocks = article.content?.blocks ?? [];
  if (blocks.length === 0) return null;
  const entities = entityLookup(article);
  const imageUrls = new Map<string, string>();
  for (const media of article.media_entities ?? []) {
    const url = media.media_info?.original_img_url;
    if (media.media_id && url) imageUrls.set(media.media_id, url);
  }

  const parts: Array<{ text: string; list: string | null }> = [];
  let ordered = 0;
  for (const block of blocks) {
    const type = block.type ?? 'unstyled';
    if (type !== 'ordered-list-item') ordered = 0;
    let text: string;
    let list: string | null = null;
    if (type === 'atomic') {
      text = atomicMarkdown(block, entities, imageUrls);
    } else if (type === 'header-one' || type === 'header-two' || type === 'header-three') {
      const level = type === 'header-one' ? '##' : type === 'header-two' ? '###' : '####';
      const heading = inlineMarkdown(block, entities, { styles: false }).replace(/\s*\n\s*/g, ' ').trim();
      text = heading ? `${level} ${heading}` : '';
    } else if (type === 'unordered-list-item') {
      text = `- ${inlineMarkdown(block, entities, { styles: true }).trim().replace(/\n+/g, '\n  ')}`;
      list = type;
    } else if (type === 'ordered-list-item') {
      ordered += 1;
      text = `${ordered}. ${inlineMarkdown(block, entities, { styles: true }).trim().replace(/\n+/g, '\n   ')}`;
      list = type;
    } else if (type === 'blockquote') {
      text = inlineMarkdown(block, entities, { styles: true })
        .trim()
        .split('\n')
        .map((line) => `> ${line}`.trimEnd())
        .join('\n');
    } else if (type === 'code-block') {
      text = block.text?.trim() ? `\`\`\`\n${block.text.replace(/\s+$/, '')}\n\`\`\`` : '';
    } else {
      text = inlineMarkdown(block, entities, { styles: true }).trim();
    }
    if (!text || text === '-' || /^\d+\.$/.test(text)) continue;
    parts.push({ text, list });
  }
  if (parts.length === 0) return null;

  let body = '';
  parts.forEach((part, index) => {
    if (index > 0) {
      const previous = parts[index - 1];
      body += part.list && part.list === previous.list ? '\n' : '\n\n';
    }
    body += part.text;
  });
  const title = article.title?.replace(/\s+/g, ' ').trim();
  const markdown = `${title ? `# ${title}\n\n` : ''}${body}`
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return markdown || null;
}

function postText(post: FxThreadPost): string {
  if (typeof post.text === 'string' && post.text.trim()) return post.text.trim();
  if (typeof post.raw_text === 'string' && post.raw_text.trim()) return post.raw_text.trim();
  if (post.raw_text && typeof post.raw_text === 'object' && post.raw_text.text?.trim()) return post.raw_text.text.trim();
  return '';
}

function postMediaLines(post: FxThreadPost): string[] {
  const lines: string[] = [];
  for (const item of post.media?.all ?? []) {
    const type = (item.type || '').toLowerCase();
    if (type === 'photo' && item.url) lines.push(`![image](${item.url})`);
    else if (type === 'video' || type === 'gif' || type === 'animated_gif') lines.push('[video]');
  }
  return lines;
}

/**
 * Posts of a thread as Markdown, one after another with a rule between them.
 * The saved post's own media is stored with the bookmark, so only the other posts list theirs.
 */
export function threadToMarkdown(posts: FxThreadPost[], savedId: string | null, options?: { skipSaved?: boolean }): string | null {
  const parts: string[] = [];
  for (const post of posts) {
    const isSaved = savedId != null && String(post.id) === savedId;
    if (isSaved && options?.skipSaved) continue;
    const lines = [postText(post), ...(isSaved ? [] : postMediaLines(post))].filter(Boolean);
    if (lines.length > 0) parts.push(lines.join('\n\n'));
  }
  return parts.length > 0 ? parts.join('\n\n---\n\n') : null;
}

/** The long text for a looked-up post: its article, its thread, or nothing when the post stands alone. */
export function longTextFromLookup(
  status: FxThreadPost,
  thread: FxThreadPost[],
  savedId: string | null
): { longText: string; longTextSource: LongTextSource } | null {
  const article = status.article ? articleToMarkdown(status.article) : null;
  if (article) {
    const followUps = thread.length > 1 ? threadToMarkdown(thread, savedId, { skipSaved: true }) : null;
    const longText = followUps ? `${article}\n\n---\n\n${followUps}` : article;
    return { longText: longText.slice(0, MAX_LONG_TEXT), longTextSource: 'article' };
  }
  if (thread.length > 1) {
    const longText = threadToMarkdown(thread, savedId);
    if (longText) return { longText: longText.slice(0, MAX_LONG_TEXT), longTextSource: 'thread' };
  }
  return null;
}

function statusIdFor(bookmark: { url: string | null; externalId: string | null }): string | null {
  if (bookmark.externalId && /^\d+$/.test(bookmark.externalId)) return bookmark.externalId;
  return bookmark.url?.match(/\/status\/(\d+)/)?.[1] ?? null;
}

async function lookupThread(statusId: string): Promise<{ status: FxThreadPost; thread: FxThreadPost[] }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30_000);
  try {
    const response = await fetch(`https://api.fxtwitter.com/2/thread/${statusId}`, {
      signal: controller.signal,
      headers: { 'User-Agent': 'cognia-insightarium', Accept: 'application/json' },
    });
    if (response.status === 404) throw new MediaRequestError('Post not found', 404);
    if (response.status === 401) throw new MediaRequestError('Post is private', 401);
    if (response.status === 403 || response.status === 429) {
      throw new MediaRequestError('Post lookup was refused. Try again later.', 429);
    }
    if (!response.ok) throw new MediaRequestError(`Post lookup failed (${response.status})`, 502);
    const body = (await response.json()) as { code?: number; status?: FxThreadPost; thread?: FxThreadPost[] | null };
    if (body.code === 404) throw new MediaRequestError('Post not found', 404);
    if (body.code === 401) throw new MediaRequestError('Post is private', 401);
    if (!body.status) throw new MediaRequestError('Post lookup returned no post', 502);
    const thread = Array.isArray(body.thread) && body.thread.length > 0 ? body.thread : [body.status];
    return { status: body.status, thread };
  } catch (error) {
    if (error instanceof MediaRequestError) throw error;
    throw new MediaRequestError('Post lookup failed', 502);
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Look up the full article or thread behind one X bookmark and store it.
 * A post already looked up is left alone unless force is set. Text found earlier is kept when a later lookup finds none.
 */
export async function fetchBookmarkLongText(bookmarkId: string, options?: { force?: boolean }): Promise<LongTextResult> {
  const bookmark = await prisma.bookmark.findUnique({ where: { id: bookmarkId } });
  if (!bookmark || bookmark.deletedAt) throw new MediaRequestError('Bookmark not found', 404);
  if (bookmark.source !== 'x') throw new MediaRequestError('Long text is only supported for X bookmarks', 400);

  const current = {
    longText: bookmark.longText,
    longTextSource: (bookmark.longTextSource as LongTextSource | null) ?? null,
  };
  if (bookmark.longTextResolvedAt && options?.force !== true) return { ...current, unavailable: null };

  const statusId = statusIdFor(bookmark);
  if (!statusId) throw new MediaRequestError('Bookmark has no X status URL', 400);

  let found: ReturnType<typeof longTextFromLookup>;
  try {
    const { status, thread } = await lookupThread(statusId);
    found = longTextFromLookup(status, thread, statusId);
  } catch (error) {
    const gone = error instanceof MediaRequestError && (error.statusCode === 404 || error.statusCode === 401);
    if (!gone) throw error;
    const unavailable = (error as MediaRequestError).statusCode === 404 ? 'not_found' : 'private';
    await prisma.bookmark.update({ where: { id: bookmarkId }, data: { longTextResolvedAt: new Date() } });
    await recordLookupOutcome(bookmarkId, unavailable);
    return { ...current, unavailable };
  }

  const kept =
    current.longText && current.longTextSource
      ? { longText: current.longText, longTextSource: current.longTextSource }
      : null;
  const next = found ?? kept;
  const changed = (next?.longText ?? null) !== current.longText || (next?.longTextSource ?? null) !== current.longTextSource;
  await prisma.bookmark.update({
    where: { id: bookmarkId },
    data: {
      longText: next?.longText ?? null,
      longTextSource: next?.longTextSource ?? null,
      longTextResolvedAt: new Date(),
      lookupUnavailable: null,
      lookupCheckedAt: new Date(),
    },
  });
  await storeInlineImagesSafely(bookmarkId, next?.longText ?? null);
  if (changed) await reindexBookmarkAndReferencersSafely(bookmarkId);
  return { longText: next?.longText ?? null, longTextSource: next?.longTextSource ?? null, unavailable: null };
}

/** Store a bookmark's inline images. A failure is logged and left for the next run, so the text itself is kept. */
async function storeInlineImagesSafely(
  bookmarkId: string,
  longText: string | null
): Promise<{ downloaded: number; failed: number }> {
  try {
    const stored = await storeInlineImages(bookmarkId, longText);
    return { downloaded: stored.downloaded, failed: stored.failed };
  } catch (error) {
    logger.error('Failed to store inline images', { bookmarkId, error });
    return { downloaded: 0, failed: 0 };
  }
}

/** Bookmarks whose article or thread links an image that has no media row yet, or one still waiting to download. */
async function bookmarksWithPendingInlineImages(): Promise<Array<{ id: string; longText: string }>> {
  const candidates = await prisma.bookmark.findMany({
    where: { source: 'x', deletedAt: null, longText: { contains: '![image](' } },
    select: { id: true, longText: true, media: { select: { externalKey: true, status: true } } },
    orderBy: [{ savedDirectly: 'desc' }, { createdAt: 'desc' }],
  });
  const pending: Array<{ id: string; longText: string }> = [];
  for (const bookmark of candidates) {
    if (!bookmark.longText) continue;
    const statusByKey = new Map(bookmark.media.map((row) => [row.externalKey, row.status]));
    const waiting = inlineImageRefs(bookmark.longText).some((ref) => {
      const status = statusByKey.get(ref.externalKey);
      return status == null || status === 'pending';
    });
    if (waiting) pending.push({ id: bookmark.id, longText: bookmark.longText });
  }
  return pending;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Look up X bookmarks that have not been checked for an article or thread yet, saved posts first.
 * Lookups are spaced out. When the lookup service refuses a request, the run stops so the caller can wait.
 * Then downloads images inside stored articles and threads that are not saved yet, for up to the same number of bookmarks.
 */
export async function fetchMissingLongText(options?: { limit?: number }): Promise<MissingLongTextResult> {
  const where = { source: 'x', deletedAt: null, longTextResolvedAt: null };
  const limit = options?.limit ?? DEFAULT_BATCH;
  const bookmarks = await prisma.bookmark.findMany({
    where,
    select: { id: true },
    orderBy: [{ savedDirectly: 'desc' }, { createdAt: 'desc' }],
    take: limit,
  });

  const result: MissingLongTextResult = {
    examined: 0,
    articles: 0,
    threads: 0,
    none: 0,
    unavailable: 0,
    remaining: 0,
    inlineImages: { downloaded: 0, failed: 0 },
    stopped: null,
    errors: [],
  };

  for (const [index, bookmark] of bookmarks.entries()) {
    if (index > 0) await sleep(LOOKUP_DELAY_MS);
    try {
      const found = await fetchBookmarkLongText(bookmark.id);
      result.examined += 1;
      if (found.unavailable) result.unavailable += 1;
      else if (found.longTextSource === 'article') result.articles += 1;
      else if (found.longTextSource === 'thread') result.threads += 1;
      else result.none += 1;
    } catch (error) {
      if (error instanceof MediaRequestError && error.statusCode === 429) {
        logger.warn('Post lookup refused, stopping this run', { bookmarkId: bookmark.id });
        result.stopped = 'throttled';
        break;
      }
      const message = error instanceof Error ? error.message : 'Failed to look up post';
      logger.error('Failed to fetch long text', { bookmarkId: bookmark.id, error });
      result.examined += 1;
      result.errors.push({ bookmarkId: bookmark.id, error: message });
    }
  }

  for (const bookmark of (await bookmarksWithPendingInlineImages()).slice(0, limit)) {
    const stored = await storeInlineImagesSafely(bookmark.id, bookmark.longText);
    result.inlineImages.downloaded += stored.downloaded;
    result.inlineImages.failed += stored.failed;
  }

  result.remaining =
    (await prisma.bookmark.count({ where })) + (await bookmarksWithPendingInlineImages()).length;
  return result;
}
