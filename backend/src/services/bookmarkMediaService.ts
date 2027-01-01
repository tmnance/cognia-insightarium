import { BookmarkMedia } from '@prisma/client';
import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { prisma } from '../db/prismaClient';
import {
  serializeBookmarkMedia,
  serializeBookmarkReference,
  SerializedBookmarkMedia,
  SerializedReference,
} from '../serializers/bookmarkMediaSerializer';
import { logger } from '../utils/logger';
import { reindexBookmarkAndReferencersSafely } from './searchIndexService';
import { BookmarkMediaInput } from '../validators/schemas';

const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const mediaRoot = path.join(backendRoot, 'data', 'media');
const MAX_BYTES = 250 * 1024 * 1024;
const GONE_MESSAGE = 'The post is no longer available on X';
const ALLOWED_HOSTS = new Set(['pbs.twimg.com', 'video.twimg.com']);
const DOWNLOAD_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Referer: 'https://x.com/',
  Accept: '*/*',
};

export class MediaRequestError extends Error {
  statusCode: number;

  constructor(message: string, statusCode: number) {
    super(message);
    this.name = 'MediaRequestError';
    this.statusCode = statusCode;
  }
}

type MediaKind = 'photo' | 'gif' | 'video';

interface NormalizedMedia {
  position: number;
  kind: MediaKind;
  externalKey: string;
  remoteUrl: string | null;
  posterUrl: string | null;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  /** Highest bitrate first. Videos include smaller renditions under the size cap. */
  candidateUrls: string[];
  subtitlePlaylists: string[];
}

interface FxFormat {
  url?: string;
  bitrate?: number;
}

interface FxMediaItem {
  type?: string;
  url?: string;
  thumbnail_url?: string;
  width?: number;
  height?: number;
  duration?: number;
  formats?: FxFormat[];
  variants?: FxFormat[];
}

interface FxTweet {
  /** "tombstone" marks a quoted post that is gone: it carries an id and no content. */
  type?: string;
  id?: string | number;
  text?: string;
  url?: string;
  created_at?: string;
  raw_text?: { text?: string } | string;
  author?: { screen_name?: string };
  quote?: FxTweet | null;
  media?: {
    all?: FxMediaItem[];
    photos?: FxMediaItem[];
    videos?: FxMediaItem[];
    gifs?: FxMediaItem[];
  };
}

export interface StatusRef {
  kind: 'quote' | 'link';
  id: string;
  handle: string | null;
  text?: string | null;
  createdAt?: Date | null;
}

export interface MediaFetchResult {
  media: SerializedBookmarkMedia[];
  downloaded: number;
  failed: number;
  unavailable: 'not_found' | 'private' | null;
  references: SerializedReference[];
  content: string | null;
}

export interface MissingMediaFetchResult {
  examined: number;
  downloaded: number;
  failed: number;
  errors: Array<{ bookmarkId: string; error: string }>;
}

function mediaKind(kind: string): MediaKind {
  if (kind === 'gif' || kind === 'video' || kind === 'photo') return kind;
  throw new MediaRequestError(`Unknown media kind ${kind}`, 400);
}

export function assertAllowedMediaUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new MediaRequestError('Invalid media URL', 400);
  }
  if (url.protocol !== 'https:' || !ALLOWED_HOSTS.has(url.hostname)) {
    throw new MediaRequestError('Media host is not allowed', 400);
  }
  return url;
}

export function normalizeMediaUrl(raw: string, kind: MediaKind): string {
  const url = assertAllowedMediaUrl(raw);
  if (kind === 'photo') {
    if (url.hostname !== 'pbs.twimg.com') {
      throw new MediaRequestError('Photo URL host is not allowed', 400);
    }
    const id = url.pathname.match(/\/media\/([^./]+)/)?.[1];
    if (!id) throw new MediaRequestError('Unrecognized photo URL', 400);
    const format = url.searchParams.get('format');
    const extFromPath = url.pathname.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
    let ext = (format || extFromPath || 'jpg').toLowerCase();
    if (ext === 'jpeg') ext = 'jpg';
    if (ext !== 'jpg' && ext !== 'png' && ext !== 'webp') ext = 'jpg';
    return `https://pbs.twimg.com/media/${id}.${ext}?name=orig`;
  }
  url.hash = '';
  return url.toString();
}

function mediaIdFromUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    const photo = url.pathname.match(/\/media\/([^./]+)/);
    if (photo) return photo[1];
    const video = url.pathname.match(/\/(?:ext_tw_video|amplify_video|tweet_video)\/([^/]+)/);
    if (video) return video[1];
    const file = url.pathname.split('/').filter(Boolean).pop();
    if (!file) return null;
    return file.replace(/\.[a-z0-9]+$/i, '');
  } catch {
    return null;
  }
}

function buildExternalKey(kind: MediaKind, remoteUrl: string | null, posterUrl: string | null, position: number): string {
  const remoteId = remoteUrl ? mediaIdFromUrl(remoteUrl) : null;
  if (remoteId) return `${kind}:${remoteId}`;
  const posterId = posterUrl ? mediaIdFromUrl(posterUrl) : null;
  if (posterId) return `${kind}:poster:${posterId}`;
  return `${kind}:pos:${position}`;
}

function fileBase(externalKey: string): string {
  return externalKey.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 120);
}

function resolveMediaPath(storagePath: string): string {
  const absolute = path.resolve(mediaRoot, storagePath);
  const rootWithSep = mediaRoot.endsWith(path.sep) ? mediaRoot : `${mediaRoot}${path.sep}`;
  if (absolute !== mediaRoot && !absolute.startsWith(rootWithSep)) {
    throw new MediaRequestError('Media not found', 404);
  }
  return absolute;
}

function safePosterUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    return normalizeMediaUrl(raw, 'photo');
  } catch {
    return null;
  }
}

function intOrNull(value: number | undefined): number | null {
  if (value == null || !Number.isFinite(value) || value <= 0) return null;
  return Math.round(value);
}

/** fxtwitter reports duration in seconds. */
function durationMs(seconds: number | undefined): number | null {
  if (seconds == null || !Number.isFinite(seconds) || seconds <= 0) return null;
  return Math.round(seconds * 1000);
}

function extFor(mimeType: string, finalUrl: string): string {
  const byMime: Record<string, string> = {
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'video/mp4': 'mp4',
  };
  if (byMime[mimeType]) return byMime[mimeType];
  const fromUrl = new URL(finalUrl).pathname.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
  if (fromUrl === 'jpeg') return 'jpg';
  if (fromUrl && ['jpg', 'png', 'webp', 'gif', 'mp4'].includes(fromUrl)) return fromUrl;
  return 'bin';
}

function fxCandidateUrls(item: FxMediaItem): string[] {
  const formats = (item.formats ?? []).filter((format) => {
    return typeof format.url === 'string' && format.url.length > 0 && !format.url.includes('.m3u8');
  });
  formats.sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0));
  const urls = formats.map((format) => format.url as string);
  if (typeof item.url === 'string' && item.url.length > 0 && !item.url.includes('.m3u8') && !urls.includes(item.url)) {
    urls.unshift(item.url);
  }
  return [...new Set(urls)];
}

function fxSubtitlePlaylists(item: FxMediaItem): string[] {
  const urls: string[] = [];
  const collect = (url?: string) => {
    if (typeof url === 'string' && url.includes('.m3u8')) urls.push(url);
  };
  collect(item.url);
  for (const format of item.formats ?? []) collect(format.url);
  for (const variant of item.variants ?? []) collect(variant.url);
  return [...new Set(urls)];
}

function kindFromFx(item: FxMediaItem, url: string): MediaKind {
  const type = (item.type || '').toLowerCase();
  if (type === 'gif' || type === 'animated_gif') return 'gif';
  if (type === 'video') return 'video';
  if (type === 'photo') return 'photo';
  if (url.includes('/tweet_video/')) return 'gif';
  if (url.includes('video.twimg.com')) return 'video';
  return 'photo';
}

function collectFxItems(tweet: FxTweet): FxMediaItem[] {
  const media = tweet.media;
  if (!media) return [];
  if (Array.isArray(media.all) && media.all.length > 0) {
    return media.all.filter((item) => item && item.type !== 'mosaic_photo');
  }
  return [...(media.photos ?? []), ...(media.videos ?? []), ...(media.gifs ?? [])];
}

function normalizeFxMedia(tweet: FxTweet): NormalizedMedia[] {
  const normalized: NormalizedMedia[] = [];
  const seen = new Set<string>();
  for (const item of collectFxItems(tweet)) {
    const candidateUrls = fxCandidateUrls(item);
    const rawUrl = candidateUrls[0];
    if (!rawUrl) continue;
    try {
      const kind = kindFromFx(item, rawUrl);
      const remoteUrl = normalizeMediaUrl(rawUrl, kind);
      const posterUrl = safePosterUrl(item.thumbnail_url);
      const externalKey = buildExternalKey(kind, remoteUrl, posterUrl, normalized.length);
      if (seen.has(externalKey)) continue;
      seen.add(externalKey);
      const normalizedCandidates: string[] = [];
      for (const candidate of candidateUrls) {
        try {
          const normalizedUrl = normalizeMediaUrl(candidate, kind);
          if (!normalizedCandidates.includes(normalizedUrl)) normalizedCandidates.push(normalizedUrl);
        } catch (error) {
          logger.debug('Skipping unusable media rendition', error);
        }
      }
      normalized.push({
        position: normalized.length,
        kind,
        externalKey,
        remoteUrl,
        posterUrl,
        width: intOrNull(item.width),
        height: intOrNull(item.height),
        durationMs: durationMs(item.duration),
        candidateUrls: normalizedCandidates.length > 0 ? normalizedCandidates : [remoteUrl],
        subtitlePlaylists: fxSubtitlePlaylists(item),
      });
    } catch (error) {
      logger.debug('Skipping unusable status media', error);
    }
  }
  return normalized;
}

function parseStatus(bookmark: { url: string | null; author: string | null; externalId: string | null }): { handle: string; id: string } | null {
  if (bookmark.url) {
    const match = bookmark.url.match(/https?:\/\/(?:www\.)?(?:x|twitter)\.com\/([^/?#]+)\/status\/(\d+)/i);
    if (match) return { handle: match[1], id: match[2] };
  }
  if (bookmark.externalId && /^\d+$/.test(bookmark.externalId) && bookmark.author) {
    return { handle: bookmark.author.replace(/^@+/, ''), id: bookmark.externalId };
  }
  return null;
}

interface ResolvedStatus {
  media: NormalizedMedia[];
  refs: StatusRef[];
}

function tweetText(tweet: FxTweet): string | null {
  if (typeof tweet.text === 'string' && tweet.text.trim()) return tweet.text;
  if (typeof tweet.raw_text === 'string' && tweet.raw_text.trim()) return tweet.raw_text;
  if (tweet.raw_text && typeof tweet.raw_text === 'object' && tweet.raw_text.text?.trim()) return tweet.raw_text.text;
  return null;
}

function tweetStatusId(tweet: FxTweet): string | null {
  if (tweet.id != null && /^\d+$/.test(String(tweet.id))) return String(tweet.id);
  const match = tweet.url?.match(/status\/(\d+)/);
  return match?.[1] ?? null;
}

function parseCreatedAt(value: string | undefined): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Status ids mentioned in caption text, including URLs the bookmarks page split across lines. */
export function statusRefsFromText(text: string | null | undefined, ownId: string | null): StatusRef[] {
  if (!text) return [];
  const refs: StatusRef[] = [];
  const seen = new Set<string>();
  const add = (id: string, handle: string | null) => {
    if (!/^\d{6,}$/.test(id) || id === ownId || seen.has(id)) return;
    seen.add(id);
    refs.push({ kind: 'link', id, handle });
  };
  const withHandle = /(?:https?:\/\/(?:www\.)?)?(?:x|twitter)\.com\/([A-Za-z0-9_]+)\/[^\s]*?status\/(\d+)/gi;
  for (const match of text.matchAll(withHandle)) {
    const handle = match[1];
    add(match[2], handle.toLowerCase() === 'i' ? null : handle);
  }
  for (const match of text.matchAll(/status\/\s*(\d+)/gi)) add(match[1], null);
  return refs;
}

function refsFromTweet(tweet: FxTweet, ownId: string | null): StatusRef[] {
  const refs: StatusRef[] = [];
  const quote = tweet.quote;
  if (quote && typeof quote === 'object' && quote.type !== 'tombstone') {
    const id = tweetStatusId(quote);
    if (id && id !== ownId) {
      const handle = quote.author?.screen_name?.replace(/^@+/, '') || null;
      refs.push({
        kind: 'quote',
        id,
        handle,
        text: tweetText(quote),
        createdAt: parseCreatedAt(quote.created_at),
      });
    }
  }
  return mergeStatusRefs(refs, [
    ...statusRefsFromText(tweetText(tweet), ownId),
    ...statusRefsFromText(tweet.url, ownId),
  ]);
}

function contentWithoutStatusRefs(content: string, refs: StatusRef[]): string | null {
  let next = content;
  for (const ref of refs) {
    next = next.replace(new RegExp(`https?:\\/\\/\\S*${ref.id}\\S*`, 'g'), '');
    next = next.replace(new RegExp(`(?:x|twitter)\\.com\\/\\S*${ref.id}\\S*`, 'g'), '');
  }
  const cleaned = next.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').replace(/[ \t]{2,}/g, ' ').trim();
  return cleaned || null;
}

function mergeStatusRefs(primary: StatusRef[], extra: StatusRef[]): StatusRef[] {
  const byId = new Map<string, StatusRef>();
  for (const ref of [...primary, ...extra]) {
    const existing = byId.get(ref.id);
    if (!existing) {
      byId.set(ref.id, ref);
      continue;
    }
    if (ref.kind === 'quote') {
      byId.set(ref.id, { ...existing, ...ref, kind: 'quote', text: ref.text ?? existing.text, handle: ref.handle ?? existing.handle });
      continue;
    }
    if (!existing.text && ref.text) byId.set(ref.id, { ...existing, text: ref.text });
    if (!existing.handle && ref.handle) byId.set(ref.id, { ...existing, handle: ref.handle });
  }
  return [...byId.values()].slice(0, 8);
}

function lookupError(status: number): MediaRequestError | null {
  if (status === 404) return new MediaRequestError('Post not found', 404);
  if (status === 401) return new MediaRequestError('Post is private', 401);
  if (status === 403 || status === 429) return new MediaRequestError('Post lookup was refused. Try again later.', 429);
  if (status < 200 || status >= 300) return new MediaRequestError(`Status lookup failed (${status})`, 502);
  return null;
}

async function lookupJson(endpoint: string): Promise<{ code?: number; tweet?: FxTweet; status?: FxTweet }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20_000);
  try {
    const response = await fetch(endpoint, {
      signal: controller.signal,
      headers: { 'User-Agent': 'cognia-insightarium', Accept: 'application/json' },
    });
    const failed = lookupError(response.status);
    if (failed) throw failed;
    const body = (await response.json()) as { code?: number; tweet?: FxTweet; status?: FxTweet };
    const inBody = typeof body.code === 'number' ? lookupError(body.code) : null;
    if (inBody) throw inBody;
    return body;
  } catch (error) {
    if (error instanceof MediaRequestError) throw error;
    throw new MediaRequestError('Status lookup failed', 502);
  } finally {
    clearTimeout(timeout);
  }
}

function isGone(error: unknown): error is MediaRequestError {
  return error instanceof MediaRequestError && (error.statusCode === 404 || error.statusCode === 401);
}

/**
 * Look a post up. The status endpoint reports some posts as missing that the thread endpoint still finds,
 * so a post counts as gone only when both say so.
 */
async function lookupTweet(status: { handle: string; id: string }): Promise<FxTweet> {
  try {
    const body = await lookupJson(`https://api.fxtwitter.com/${encodeURIComponent(status.handle)}/status/${status.id}`);
    if (!body.tweet) throw new MediaRequestError('Status lookup returned no post', 502);
    return body.tweet;
  } catch (error) {
    if (!isGone(error)) throw error;
  }
  const body = await lookupJson(`https://api.fxtwitter.com/2/thread/${status.id}`);
  if (!body.status) throw new MediaRequestError('Status lookup returned no post', 502);
  return body.status;
}

async function resolveStatus(bookmark: {
  url: string | null;
  author: string | null;
  externalId: string | null;
}): Promise<ResolvedStatus> {
  const status = parseStatus(bookmark);
  if (!status) throw new MediaRequestError('Bookmark has no X status URL', 400);
  const tweet = await lookupTweet(status);
  return { media: normalizeFxMedia(tweet), refs: refsFromTweet(tweet, bookmark.externalId) };
}

/** Record what the last post lookup said: found (null), or why the post could not be reached. */
export async function recordLookupOutcome(
  bookmarkId: string,
  unavailable: 'not_found' | 'private' | null
): Promise<void> {
  await prisma.bookmark.update({
    where: { id: bookmarkId },
    data: { lookupUnavailable: unavailable, lookupCheckedAt: new Date() },
  });
}

async function removeStoredFile(storagePath: string): Promise<void> {
  try {
    await fs.rm(resolveMediaPath(storagePath), { force: true });
  } catch (error) {
    logger.warn('Failed to remove stored media file', error);
  }
}

async function fileExists(storagePath: string): Promise<boolean> {
  try {
    await fs.access(resolveMediaPath(storagePath));
    return true;
  } catch {
    return false;
  }
}

/** Drop attached media the status lookup did not confirm, including URL-less placeholders. Inline images stay. */
async function dropUnconfirmedMedia(bookmarkId: string, keepKeys: Set<string>): Promise<void> {
  const existing = await prisma.bookmarkMedia.findMany({ where: { bookmarkId, placement: 'attached' } });
  for (const row of existing) {
    if (keepKeys.has(row.externalKey)) continue;
    if (row.storagePath) await removeStoredFile(row.storagePath);
    await prisma.bookmarkMedia.delete({ where: { id: row.id } });
  }
}

async function upsertNormalized(bookmarkId: string, items: NormalizedMedia[]): Promise<void> {
  for (const item of items) {
    const existing = await prisma.bookmarkMedia.findUnique({
      where: { bookmarkId_externalKey: { bookmarkId, externalKey: item.externalKey } },
    });
    if (!existing) {
      await prisma.bookmarkMedia.create({
        data: {
          bookmarkId,
          position: item.position,
          kind: item.kind,
          externalKey: item.externalKey,
          remoteUrl: item.remoteUrl,
          posterUrl: item.posterUrl,
          width: item.width,
          height: item.height,
          durationMs: item.durationMs,
          status: 'pending',
        },
      });
      continue;
    }

    const remoteChanged = item.remoteUrl != null && item.remoteUrl !== existing.remoteUrl;
    if (remoteChanged && existing.storagePath) {
      await removeStoredFile(existing.storagePath);
    }

    await prisma.bookmarkMedia.update({
      where: { id: existing.id },
      data: {
        position: item.position,
        placement: 'attached',
        kind: item.kind,
        remoteUrl: item.remoteUrl ?? existing.remoteUrl,
        posterUrl: item.posterUrl ?? existing.posterUrl,
        width: item.width ?? existing.width,
        height: item.height ?? existing.height,
        durationMs: item.durationMs ?? existing.durationMs,
        ...(remoteChanged
          ? { status: 'pending', storagePath: null, mimeType: null, byteSize: null, fetchedAt: null, error: null }
          : {}),
      },
    });
  }
}

export async function upsertBookmarkMedia(bookmarkId: string, items: BookmarkMediaInput[]): Promise<void> {
  const normalized: NormalizedMedia[] = [];
  const seen = new Set<string>();
  items.forEach((item, position) => {
    const remoteUrl = item.remoteUrl ? normalizeMediaUrl(item.remoteUrl, item.kind) : null;
    const posterUrl = item.posterUrl ? normalizeMediaUrl(item.posterUrl, 'photo') : null;
    if (item.kind !== 'video' && !remoteUrl) {
      throw new MediaRequestError(`${item.kind} media requires a remote URL`, 400);
    }
    const externalKey = buildExternalKey(item.kind, remoteUrl, posterUrl, position);
    if (seen.has(externalKey)) return;
    seen.add(externalKey);
    normalized.push({
      position,
      kind: item.kind,
      externalKey,
      remoteUrl,
      posterUrl,
      width: null,
      height: null,
      durationMs: null,
      candidateUrls: remoteUrl ? [remoteUrl] : [],
      subtitlePlaylists: [],
    });
  });
  await upsertNormalized(bookmarkId, normalized);
}

/** True when the sync has a photo, GIF, or video this bookmark does not already know about. */
export async function incomingMediaNeedsSave(bookmarkId: string, items: BookmarkMediaInput[]): Promise<boolean> {
  if (items.length === 0) return false;
  const existing = await prisma.bookmarkMedia.findMany({
    where: { bookmarkId },
    select: { externalKey: true, kind: true, remoteUrl: true },
  });
  const byKey = new Map(existing.map((row) => [row.externalKey, row]));
  const seen = new Set<string>();
  for (let position = 0; position < items.length; position++) {
    const item = items[position];
    let remoteUrl: string | null = null;
    let posterUrl: string | null = null;
    try {
      remoteUrl = item.remoteUrl ? normalizeMediaUrl(item.remoteUrl, item.kind) : null;
      posterUrl = item.posterUrl ? normalizeMediaUrl(item.posterUrl, 'photo') : null;
    } catch {
      return true;
    }
    if (item.kind !== 'video' && !remoteUrl) return true;
    const externalKey = buildExternalKey(item.kind, remoteUrl, posterUrl, position);
    if (seen.has(externalKey)) continue;
    seen.add(externalKey);
    const row = byKey.get(externalKey);
    if (!row) {
      const placeholderAlreadyKnown =
        (item.kind === 'video' || item.kind === 'gif') &&
        remoteUrl == null &&
        existing.some((candidate) => candidate.kind === 'video' || candidate.kind === 'gif');
      if (!placeholderAlreadyKnown) return true;
      continue;
    }
    if (remoteUrl && row.remoteUrl == null) return true;
  }
  return false;
}

/** True when a quoted or linked post is not already attached to this bookmark. */
export async function incomingReferencesNeedSave(
  bookmarkId: string,
  ownExternalId: string | null,
  refs: Array<{ kind: 'quote' | 'link'; url: string }>
): Promise<boolean> {
  if (refs.length === 0) return false;
  const existing = await prisma.bookmarkReference.findMany({
    where: { fromBookmarkId: bookmarkId },
    select: { kind: true, toBookmark: { select: { externalId: true } } },
  });
  const byId = new Map(existing.map((row) => [row.toBookmark.externalId, row.kind]));
  for (const ref of refs) {
    const id = ref.url.match(/status\/(\d+)/)?.[1];
    if (!id || id === ownExternalId) continue;
    const kind = byId.get(id);
    if (!kind || (ref.kind === 'quote' && kind !== 'quote')) return true;
  }
  return false;
}

async function markFailed(id: string, message: string): Promise<BookmarkMedia> {
  return prisma.bookmarkMedia.update({
    where: { id },
    data: { status: 'failed', error: message.slice(0, 500) },
  });
}

async function downloadToFile(
  url: string,
  bookmarkId: string,
  externalKey: string
): Promise<{ byteSize: number; mimeType: string; absolutePath: string }> {
  assertAllowedMediaUrl(url);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 120_000);
  const dir = path.join(mediaRoot, bookmarkId);
  await fs.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `${fileBase(externalKey)}.partial`);

  try {
    const response = await fetch(url, {
      signal: controller.signal,
      redirect: 'follow',
      headers: DOWNLOAD_HEADERS,
    });
    if (!response.ok) throw new Error(`Download failed (${response.status})`);
    assertAllowedMediaUrl(response.url);
    const mimeType = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!mimeType || mimeType.startsWith('text/') || mimeType === 'application/json') {
      throw new Error(`Unexpected media type ${mimeType || 'unknown'}`);
    }
    const declared = Number(response.headers.get('content-length') || 0);
    if (Number.isFinite(declared) && declared > MAX_BYTES) {
      await response.body?.cancel();
      throw new Error('Media file exceeds 250MB');
    }
    if (!response.body) throw new Error('Empty media response');

    let bytes = 0;
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytes += chunk.length;
        if (bytes > MAX_BYTES) {
          callback(new Error('Media file exceeds 250MB'));
          return;
        }
        callback(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(response.body), counter, createWriteStream(tmp));

    const absolutePath = path.join(dir, `${fileBase(externalKey)}.${extFor(mimeType, response.url)}`);
    await fs.rename(tmp, absolutePath);
    return { byteSize: bytes, mimeType, absolutePath };
  } catch (error) {
    await fs.rm(tmp, { force: true });
    if (error instanceof Error && error.name === 'AbortError') {
      throw new Error('Download timed out');
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

async function downloadOne(media: BookmarkMedia, candidateUrls?: string[]): Promise<BookmarkMedia> {
  if (!media.remoteUrl && (!candidateUrls || candidateUrls.length === 0)) {
    return markFailed(media.id, 'No downloadable media URL');
  }
  const kind = mediaKind(media.kind);
  const urls = candidateUrls && candidateUrls.length > 0 ? candidateUrls : [media.remoteUrl as string];
  let lastError = 'Download failed';
  for (const rawUrl of urls) {
    try {
      const url = normalizeMediaUrl(rawUrl, kind);
      const downloaded = await downloadToFile(url, media.bookmarkId, media.externalKey);
      if (media.storagePath) {
        const previous = resolveMediaPath(media.storagePath);
        if (previous !== downloaded.absolutePath) await fs.rm(previous, { force: true });
      }
      return prisma.bookmarkMedia.update({
        where: { id: media.id },
        data: {
          status: 'stored',
          storagePath: path.relative(mediaRoot, downloaded.absolutePath),
          mimeType: downloaded.mimeType,
          byteSize: downloaded.byteSize,
          remoteUrl: url,
          fetchedAt: new Date(),
          error: null,
        },
      });
    } catch (error) {
      lastError = error instanceof Error ? error.message : 'Download failed';
      if (!lastError.includes('250MB')) break;
    }
  }
  return markFailed(media.id, lastError);
}

const INLINE_IMAGE_LINK = /!\[image\]\((https:\/\/[^)\s]+)\)/g;
const INLINE_POSITION_START = 1000;

/** The stored key of each image linked inside an article or thread, in reading order, with its normalized URL. */
export function inlineImageRefs(longText: string | null | undefined): Array<{ externalKey: string; remoteUrl: string }> {
  if (!longText) return [];
  const refs: Array<{ externalKey: string; remoteUrl: string }> = [];
  const seen = new Set<string>();
  for (const match of longText.matchAll(INLINE_IMAGE_LINK)) {
    let remoteUrl: string;
    try {
      remoteUrl = normalizeMediaUrl(match[1], 'photo');
    } catch {
      continue;
    }
    const externalKey = buildExternalKey('photo', remoteUrl, null, refs.length);
    if (seen.has(externalKey)) continue;
    seen.add(externalKey);
    refs.push({ externalKey, remoteUrl });
  }
  return refs;
}

/**
 * Store the images linked inside a bookmark's article or thread as inline media, and download the ones not yet saved.
 * An image the post also has attached keeps its attached row. Inline rows the text no longer links are removed.
 */
export async function storeInlineImages(
  bookmarkId: string,
  longText: string | null | undefined
): Promise<{ found: number; downloaded: number; failed: number }> {
  const refs = inlineImageRefs(longText);
  const existing = await prisma.bookmarkMedia.findMany({ where: { bookmarkId } });
  const byKey = new Map(existing.map((row) => [row.externalKey, row]));
  const keep = new Set(refs.map((ref) => ref.externalKey));

  for (const row of existing) {
    if (row.placement !== 'inline' || keep.has(row.externalKey)) continue;
    if (row.storagePath) await removeStoredFile(row.storagePath);
    await prisma.bookmarkMedia.delete({ where: { id: row.id } });
  }

  let downloaded = 0;
  let failed = 0;
  for (const [index, ref] of refs.entries()) {
    let row = byKey.get(ref.externalKey);
    if (!row) {
      row = await prisma.bookmarkMedia.create({
        data: {
          bookmarkId,
          position: INLINE_POSITION_START + index,
          placement: 'inline',
          kind: 'photo',
          externalKey: ref.externalKey,
          remoteUrl: ref.remoteUrl,
          status: 'pending',
        },
      });
    } else if (row.placement === 'inline' && row.position !== INLINE_POSITION_START + index) {
      row = await prisma.bookmarkMedia.update({
        where: { id: row.id },
        data: { position: INLINE_POSITION_START + index },
      });
    }
    const stored = row.status === 'stored' && row.storagePath != null && (await fileExists(row.storagePath));
    if (stored) continue;
    const next = await downloadOne(row);
    if (next.status === 'stored') downloaded += 1;
    else failed += 1;
  }
  return { found: refs.length, downloaded, failed };
}

/** WebVTT cues as paragraphs. Rolling captions that extend the previous line replace it. */
export function vttToMarkdown(vtt: string): string {
  const lines = vtt.replace(/^\uFEFF/, '').replace(/\r/g, '').split('\n');
  const cues: string[] = [];
  let buffer: string[] = [];
  let skippingNote = false;
  const flush = () => {
    const text = buffer
      .join(' ')
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/\s+/g, ' ')
      .trim();
    buffer = [];
    if (!text) return;
    const previous = cues[cues.length - 1];
    if (!previous) {
      cues.push(text);
      return;
    }
    if (text === previous || previous.startsWith(text)) return;
    if (text.startsWith(previous)) {
      cues[cues.length - 1] = text;
      return;
    }
    cues.push(text);
  };
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('WEBVTT') || trimmed.startsWith('STYLE') || trimmed.startsWith('X-TIMESTAMP-MAP')) continue;
    if (trimmed.startsWith('NOTE')) {
      skippingNote = true;
      continue;
    }
    if (skippingNote) {
      if (!trimmed) skippingNote = false;
      continue;
    }
    if (trimmed.includes('-->')) {
      flush();
      continue;
    }
    if (!trimmed) {
      flush();
      continue;
    }
    if (/^\d+$/.test(trimmed)) continue;
    buffer.push(trimmed);
  }
  flush();
  return cues.join('\n\n');
}

async function fetchAllowedText(rawUrl: string, maxChars: number): Promise<string> {
  const url = assertAllowedMediaUrl(rawUrl);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20_000);
  try {
    const response = await fetch(url.toString(), {
      signal: controller.signal,
      redirect: 'follow',
      headers: DOWNLOAD_HEADERS,
    });
    if (!response.ok) throw new Error(`Subtitle lookup failed (${response.status})`);
    assertAllowedMediaUrl(response.url);
    const text = await response.text();
    return text.length > maxChars ? text.slice(0, maxChars) : text;
  } finally {
    clearTimeout(timeout);
  }
}

function subtitlePlaylistScore(line: string): { uri: string; score: number } | null {
  if (!line.startsWith('#EXT-X-MEDIA') || !/TYPE=SUBTITLES/.test(line)) return null;
  const uri = line.match(/URI="([^"]+)"/)?.[1];
  if (!uri) return null;
  const lang = line.match(/LANGUAGE="([^"]+)"/)?.[1]?.toLowerCase() ?? '';
  const name = line.match(/NAME="([^"]+)"/)?.[1]?.toLowerCase() ?? '';
  let score = 1;
  if (lang === 'en' || lang.startsWith('en-')) score += 10;
  if (name.includes('english')) score += 5;
  if (/AUTOSELECT=YES/.test(line)) score += 1;
  return { uri, score };
}

async function subtitleFilesFromPlaylist(playlistUrl: string): Promise<string[]> {
  let playlist: string;
  try {
    playlist = await fetchAllowedText(playlistUrl, 1_000_000);
  } catch (error) {
    logger.debug('Skipping subtitle playlist', error);
    return [];
  }
  const tracks = playlist
    .split('\n')
    .map((line) => subtitlePlaylistScore(line.trim()))
    .filter((track): track is { uri: string; score: number } => track != null)
    .sort((a, b) => b.score - a.score);
  const files: string[] = [];
  for (const track of tracks) {
    let trackUrl: string;
    try {
      trackUrl = new URL(track.uri, playlistUrl).toString();
      assertAllowedMediaUrl(trackUrl);
    } catch {
      continue;
    }
    if (/\.vtt(\?|$)/i.test(trackUrl)) return [trackUrl];
    let child: string;
    try {
      child = await fetchAllowedText(trackUrl, 1_000_000);
    } catch (error) {
      logger.debug('Skipping subtitle track', error);
      continue;
    }
    for (const line of child.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      if (!/\.vtt(\?|$)/i.test(trimmed)) continue;
      try {
        const fileUrl = new URL(trimmed, trackUrl).toString();
        assertAllowedMediaUrl(fileUrl);
        files.push(fileUrl);
      } catch {
        continue;
      }
      if (files.length >= 120) return files;
    }
    if (files.length > 0) return files;
  }
  return files;
}

async function maybeStoreSubtitles(media: BookmarkMedia, playlists: string[]): Promise<BookmarkMedia> {
  if (media.text || media.kind !== 'video' || playlists.length === 0) return media;
  try {
    const chunks: string[] = [];
    for (const playlist of playlists) {
      const files = await subtitleFilesFromPlaylist(playlist);
      for (const file of files) {
        chunks.push(await fetchAllowedText(file, 500_000));
        if (chunks.join('\n').length >= 500_000) break;
      }
      if (chunks.length > 0) break;
    }
    const text = vttToMarkdown(chunks.join('\n\n')).slice(0, 100_000);
    if (!text) return media;
    return prisma.bookmarkMedia.update({
      where: { id: media.id },
      data: { text, textSource: 'subtitles' },
    });
  } catch (error) {
    logger.debug('No subtitles stored', { mediaId: media.id, error });
    return media;
  }
}

async function listBookmarkReferences(bookmarkId: string): Promise<SerializedReference[]> {
  const refs = await prisma.bookmarkReference.findMany({
    where: { fromBookmarkId: bookmarkId, toBookmark: { deletedAt: null } },
    orderBy: { createdAt: 'asc' },
    include: { toBookmark: { include: { media: { orderBy: { position: 'asc' } } } } },
  });
  return refs
    .map((ref) => serializeBookmarkReference(ref.kind, ref.toBookmark))
    .sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'quote' ? -1 : 1));
}

async function ensureReferencedBookmark(
  fromId: string,
  ref: StatusRef,
  options: { fetchMedia: boolean }
): Promise<void> {
  const url = ref.handle
    ? `https://x.com/${ref.handle}/status/${ref.id}`
    : `https://x.com/i/status/${ref.id}`;
  let target = await prisma.bookmark.findUnique({
    where: { source_externalId: { source: 'x', externalId: ref.id } },
  });
  if (!target) {
    target = await prisma.bookmark.create({
      data: {
        source: 'x',
        externalId: ref.id,
        url,
        author: ref.handle,
        content: ref.text ?? null,
        sourceCreatedAt: ref.createdAt ?? null,
        savedDirectly: false,
        firstIngestedAt: new Date(),
        lastIngestedAt: new Date(),
      },
    });
  } else if (!target.deletedAt) {
    const patch: { content?: string; author?: string; url?: string; sourceCreatedAt?: Date } = {};
    if (!target.content && ref.text) patch.content = ref.text;
    if (!target.author && ref.handle) patch.author = ref.handle;
    if (!target.url) patch.url = url;
    if (!target.sourceCreatedAt && ref.createdAt) patch.sourceCreatedAt = ref.createdAt;
    if (Object.keys(patch).length > 0) {
      target = await prisma.bookmark.update({ where: { id: target.id }, data: patch });
    }
  }
  if (target.id === fromId || target.deletedAt) return;

  const existing = await prisma.bookmarkReference.findUnique({
    where: { fromBookmarkId_toBookmarkId: { fromBookmarkId: fromId, toBookmarkId: target.id } },
  });
  if (!existing) {
    await prisma.bookmarkReference.create({
      data: { fromBookmarkId: fromId, toBookmarkId: target.id, kind: ref.kind },
    });
  } else if (ref.kind === 'quote' && existing.kind !== 'quote') {
    await prisma.bookmarkReference.update({ where: { id: existing.id }, data: { kind: 'quote' } });
  }

  if (!options.fetchMedia) return;
  try {
    await fetchBookmarkMedia(target.id, { force: false, followReferences: false });
  } catch (error) {
    logger.warn('Failed to fetch referenced post', { fromId, statusId: ref.id, error });
  }
}

async function attachReferences(
  bookmark: { id: string; externalId: string | null },
  refs: StatusRef[],
  options: { fetchMedia: boolean }
): Promise<void> {
  const seen = new Set<string>();
  for (const ref of refs.slice(0, 8)) {
    if (!ref.id || ref.id === bookmark.externalId || seen.has(ref.id)) continue;
    seen.add(ref.id);
    await ensureReferencedBookmark(bookmark.id, ref, options);
  }
}

export async function linkIncomingReferences(
  bookmarkId: string,
  ownExternalId: string | null,
  refs: Array<{ kind: 'quote' | 'link'; url: string }>
): Promise<void> {
  const parsed: StatusRef[] = [];
  for (const ref of refs) {
    const match = ref.url.match(/https?:\/\/(?:www\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]+)\/status\/(\d+)/i);
    if (!match) continue;
    parsed.push({
      kind: ref.kind,
      id: match[2],
      handle: match[1].toLowerCase() === 'i' ? null : match[1],
    });
  }
  await attachReferences({ id: bookmarkId, externalId: ownExternalId }, mergeStatusRefs(parsed, []), { fetchMedia: false });
}

export async function fetchBookmarkMedia(
  bookmarkId: string,
  options?: { force?: boolean; followReferences?: boolean }
): Promise<MediaFetchResult> {
  const bookmark = await prisma.bookmark.findUnique({
    where: { id: bookmarkId },
    include: { media: { orderBy: { position: 'asc' } } },
  });
  if (!bookmark || bookmark.deletedAt) throw new MediaRequestError('Bookmark not found', 404);
  if (bookmark.source !== 'x') throw new MediaRequestError('Media fetch is only supported for X bookmarks', 400);

  const followReferences = options?.followReferences !== false;
  let rows = bookmark.media;
  const attached = rows.filter((row) => row.placement !== 'inline');
  const needsSmallerVideo = attached.some((row) => row.kind === 'video' && row.error?.includes('250MB'));
  const needsResolve =
    options?.force === true ||
    attached.length === 0 ||
    attached.some((row) => row.remoteUrl == null) ||
    needsSmallerVideo;
  const needsStatus = needsResolve || (followReferences && bookmark.referencesResolvedAt == null);
  const candidatesByKey = new Map<string, string[]>();
  const subtitlesByKey = new Map<string, string[]>();
  let statusRefs = statusRefsFromText(bookmark.content, bookmark.externalId);
  let unavailable: 'not_found' | 'private' | null = null;

  if (needsStatus) {
    try {
      const resolved = await resolveStatus(bookmark);
      statusRefs = mergeStatusRefs(resolved.refs, statusRefs);
      if (needsResolve) {
        for (const item of resolved.media) {
          candidatesByKey.set(item.externalKey, item.candidateUrls);
          if (item.subtitlePlaylists.length > 0) subtitlesByKey.set(item.externalKey, item.subtitlePlaylists);
        }
        await dropUnconfirmedMedia(
          bookmarkId,
          new Set(resolved.media.map((item) => item.externalKey))
        );
        await upsertNormalized(bookmarkId, resolved.media);
        rows = await prisma.bookmarkMedia.findMany({
          where: { bookmarkId },
          orderBy: { position: 'asc' },
        });
      }
    } catch (error) {
      unavailable = unavailableReason(error);
      if (!unavailable) throw error;
    }
    await recordLookupOutcome(bookmarkId, unavailable);
  }

  let downloaded = 0;
  let failed = 0;
  const updated: BookmarkMedia[] = [];
  for (const row of rows) {
    let next = row;
    const alreadyStored = row.status === 'stored' && row.storagePath != null && (await fileExists(row.storagePath));
    if (!alreadyStored) {
      if (unavailable && !row.remoteUrl) {
        // The post is gone, so nothing can supply this item's address. Items the page gave an address for still download.
        if (row.status !== 'failed') next = await markFailed(row.id, GONE_MESSAGE);
        failed += 1;
      } else {
        next = await downloadOne(row, candidatesByKey.get(row.externalKey));
        if (next.status === 'stored') downloaded += 1;
        if (next.status === 'failed') failed += 1;
      }
    }
    const playlists = subtitlesByKey.get(next.externalKey) ?? [];
    if (playlists.length > 0) next = await maybeStoreSubtitles(next, playlists);
    updated.push(next);
  }

  let content = bookmark.content;
  if (followReferences && content && statusRefs.length > 0) {
    const stripped = contentWithoutStatusRefs(content, statusRefs);
    if (stripped !== content) content = stripped;
  }

  await prisma.bookmark.update({ where: { id: bookmarkId }, data: { mediaResolvedAt: new Date() } });
  if (followReferences) {
    await attachReferences(bookmark, statusRefs, { fetchMedia: true });
    await prisma.bookmark.update({
      where: { id: bookmarkId },
      data: {
        referencesResolvedAt: new Date(),
        ...(content !== bookmark.content ? { content } : {}),
      },
    });
  }

  await reindexBookmarkAndReferencersSafely(bookmarkId);

  return {
    media: updated.map(serializeBookmarkMedia),
    downloaded,
    failed,
    unavailable,
    references: await listBookmarkReferences(bookmarkId),
    content,
  };
}

function unavailableReason(error: unknown): 'not_found' | 'private' | null {
  if (!(error instanceof MediaRequestError)) return null;
  if (error.statusCode === 404) return 'not_found';
  if (error.statusCode === 401) return 'private';
  return null;
}

export async function fetchMissingXMedia(): Promise<MissingMediaFetchResult> {
  const bookmarks = await prisma.bookmark.findMany({
    where: {
      source: 'x',
      deletedAt: null,
      savedDirectly: true,
      OR: [
        { referencesResolvedAt: null },
        { mediaResolvedAt: null, media: { none: { placement: 'attached' } } },
        { media: { some: { status: 'pending' } } },
        // A failed download is tried again, except on a post the lookup could not find: nothing new can come of it.
        { lookupUnavailable: null, media: { some: { status: 'failed' } } },
      ],
    },
    select: { id: true },
    orderBy: { createdAt: 'desc' },
  });

  let downloaded = 0;
  let failed = 0;
  const errors: Array<{ bookmarkId: string; error: string }> = [];

  for (const [index, bookmark] of bookmarks.entries()) {
    if (index > 0) await new Promise((resolve) => setTimeout(resolve, 150));
    try {
      const result = await fetchBookmarkMedia(bookmark.id);
      downloaded += result.downloaded;
      failed += result.failed;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to fetch media';
      logger.error('Failed to fetch bookmark media', { bookmarkId: bookmark.id, error });
      errors.push({ bookmarkId: bookmark.id, error: message });
    }
  }

  return { examined: bookmarks.length, downloaded, failed, errors };
}

export async function getStoredMediaFile(
  bookmarkId: string,
  mediaId: string
): Promise<{ absolutePath: string; mimeType: string }> {
  const media = await prisma.bookmarkMedia.findFirst({ where: { id: mediaId, bookmarkId } });
  if (!media || media.status !== 'stored' || !media.storagePath) {
    throw new MediaRequestError('Media not found', 404);
  }
  const absolutePath = resolveMediaPath(media.storagePath);
  try {
    await fs.access(absolutePath);
  } catch {
    throw new MediaRequestError('Media not found', 404);
  }
  return { absolutePath, mimeType: media.mimeType || 'application/octet-stream' };
}
