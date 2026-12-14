import { BookmarkMedia } from '@prisma/client';
import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { prisma } from '../db/prismaClient';
import { serializeBookmarkMedia, SerializedBookmarkMedia } from '../serializers/bookmarkMediaSerializer';
import { logger } from '../utils/logger';
import { BookmarkMediaInput } from '../validators/schemas';

const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const mediaRoot = path.join(backendRoot, 'data', 'media');
const MAX_BYTES = 250 * 1024 * 1024;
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
}

interface FxTweet {
  media?: {
    all?: FxMediaItem[];
    photos?: FxMediaItem[];
    videos?: FxMediaItem[];
    gifs?: FxMediaItem[];
  };
}

export interface MediaFetchResult {
  media: SerializedBookmarkMedia[];
  downloaded: number;
  failed: number;
  unavailable: 'not_found' | 'private' | null;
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

async function resolveStatusMedia(bookmark: {
  url: string | null;
  author: string | null;
  externalId: string | null;
}): Promise<NormalizedMedia[]> {
  const status = parseStatus(bookmark);
  if (!status) throw new MediaRequestError('Bookmark has no X status URL', 400);

  const endpoint = `https://api.fxtwitter.com/${encodeURIComponent(status.handle)}/status/${status.id}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20_000);
  try {
    const response = await fetch(endpoint, {
      signal: controller.signal,
      headers: { 'User-Agent': 'cognia-insightarium', Accept: 'application/json' },
    });
    if (response.status === 404) throw new MediaRequestError('Post not found', 404);
    if (response.status === 401) throw new MediaRequestError('Post is private', 401);
    if (!response.ok) throw new MediaRequestError(`Status lookup failed (${response.status})`, 502);
    const body = (await response.json()) as { tweet?: FxTweet };
    if (!body.tweet) throw new MediaRequestError('Status lookup returned no post', 502);
    return normalizeFxMedia(body.tweet);
  } catch (error) {
    if (error instanceof MediaRequestError) throw error;
    throw new MediaRequestError('Status lookup failed', 502);
  } finally {
    clearTimeout(timeout);
  }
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
    });
  });
  await upsertNormalized(bookmarkId, normalized);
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

export async function fetchBookmarkMedia(bookmarkId: string, options?: { force?: boolean }): Promise<MediaFetchResult> {
  const bookmark = await prisma.bookmark.findUnique({
    where: { id: bookmarkId },
    include: { media: { orderBy: { position: 'asc' } } },
  });
  if (!bookmark || bookmark.deletedAt) throw new MediaRequestError('Bookmark not found', 404);
  if (bookmark.source !== 'x') throw new MediaRequestError('Media fetch is only supported for X bookmarks', 400);

  let rows = bookmark.media;
  const needsSmallerVideo = rows.some((row) => row.kind === 'video' && row.error?.includes('250MB'));
  const needsResolve =
    options?.force === true || rows.length === 0 || rows.some((row) => row.remoteUrl == null) || needsSmallerVideo;
  const candidatesByKey = new Map<string, string[]>();
  if (needsResolve) {
    let resolved: NormalizedMedia[];
    try {
      resolved = await resolveStatusMedia(bookmark);
    } catch (error) {
      const unavailable = unavailableReason(error);
      if (unavailable && rows.every((row) => row.status !== 'stored')) {
        await prisma.bookmark.update({ where: { id: bookmarkId }, data: { mediaResolvedAt: new Date() } });
        return { media: [], downloaded: 0, failed: 0, unavailable };
      }
      throw error;
    }
    const nothingToDownload = resolved.length === 0 && rows.every((row) => row.remoteUrl == null);
    if (nothingToDownload) {
      await prisma.bookmark.update({ where: { id: bookmarkId }, data: { mediaResolvedAt: new Date() } });
      return { media: [], downloaded: 0, failed: 0, unavailable: null };
    }
    if (resolved.length > 0) {
      for (const item of resolved) candidatesByKey.set(item.externalKey, item.candidateUrls);
      await prisma.bookmarkMedia.deleteMany({
        where: { bookmarkId, remoteUrl: null, status: 'pending' },
      });
      await upsertNormalized(bookmarkId, resolved);
      rows = await prisma.bookmarkMedia.findMany({
        where: { bookmarkId },
        orderBy: { position: 'asc' },
      });
    }
  }

  let downloaded = 0;
  let failed = 0;
  const updated: BookmarkMedia[] = [];
  for (const row of rows) {
    if (row.status === 'stored' && row.storagePath && (await fileExists(row.storagePath))) {
      updated.push(row);
      continue;
    }
    const next = await downloadOne(row, candidatesByKey.get(row.externalKey));
    if (next.status === 'stored') downloaded += 1;
    if (next.status === 'failed') failed += 1;
    updated.push(next);
  }

  await prisma.bookmark.update({ where: { id: bookmarkId }, data: { mediaResolvedAt: new Date() } });
  return {
    media: updated.map(serializeBookmarkMedia),
    downloaded,
    failed,
    unavailable: null,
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
      OR: [
        { mediaResolvedAt: null, media: { none: {} } },
        { media: { some: { status: { not: 'stored' } } } },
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
