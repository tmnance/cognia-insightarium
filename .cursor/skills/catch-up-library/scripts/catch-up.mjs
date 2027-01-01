#!/usr/bin/env node
/**
 * Catch-up helper for Cognia Insightarium.
 * Fetches media and long text, and prints work queues. Image reading and tagging stay in the agent session.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const BASE = (process.env.COGNIA_API_BASE || 'http://127.0.0.1:3001').replace(/\/$/, '');
const WORK_DIR = path.join(os.tmpdir(), 'cognia-catch-up');
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const CONTEXT_BUDGET = 2000;
const TAG_LIMIT = 20;

const FETCH_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 60_000;
const LONG_TEXT_BATCH = 25;
const THROTTLE_WAIT_MS = 2 * 60 * 1000;
const THROTTLE_RETRIES = 3;

function usage() {
  return `Usage:
  node .cursor/skills/catch-up-library/scripts/catch-up.mjs status
  node .cursor/skills/catch-up-library/scripts/catch-up.mjs fetch
  node .cursor/skills/catch-up-library/scripts/catch-up.mjs long-text [--limit 25]
  node .cursor/skills/catch-up-library/scripts/catch-up.mjs pending-reads [--skip-pending-fetch] [--scope untagged|tagged|all]
  node .cursor/skills/catch-up-library/scripts/catch-up.mjs save-reading <bookmarkId> <mediaId> --text-file <path>
  node .cursor/skills/catch-up-library/scripts/catch-up.mjs pending-tags [--limit 20]
  node .cursor/skills/catch-up-library/scripts/catch-up.mjs apply-tags --file <path>`;
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--skip-pending-fetch') args.skipPendingFetch = true;
    else if (token === '--scope') args.scope = argv[++i];
    else if (token === '--limit') args.limit = Number(argv[++i]);
    else if (token === '--text-file') args.textFile = argv[++i];
    else if (token === '--file') args.file = argv[++i];
    else if (token.startsWith('--')) throw new Error(`Unknown flag: ${token}`);
    else args._.push(token);
  }
  return args;
}

async function request(pathname, { method = 'GET', body, timeoutMs = DEFAULT_TIMEOUT_MS, raw = false } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${BASE}${pathname}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    if (raw) {
      if (!response.ok) {
        throw new Error(`${method} ${pathname} failed: ${response.status}`);
      }
      return response;
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.success === false) {
      throw new Error(data.error || `${method} ${pathname} failed: ${response.status}`);
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

function photoNeedsReading(item) {
  if (!item || item.kind !== 'photo' || item.status !== 'stored' || item.text) return false;
  return (item.byteSize ?? 0) <= MAX_IMAGE_BYTES;
}

function needsMediaFetch(bookmark) {
  if (bookmark.source !== 'x') return false;
  if (!bookmark.referencesResolvedAt || !bookmark.mediaResolvedAt) return true;
  const media = bookmark.media ?? [];
  return media.some((item) => item.status !== 'stored' && item.status !== 'failed');
}

function unreadPhotos(bookmark) {
  const photos = [];
  for (const item of bookmark.media ?? []) {
    if (photoNeedsReading(item)) {
      photos.push({
        bookmarkId: bookmark.id,
        mediaId: item.id,
        mimeType: item.mimeType,
        url: item.url,
      });
    }
  }
  for (const reference of bookmark.references ?? []) {
    for (const item of reference.bookmark?.media ?? []) {
      if (photoNeedsReading(item)) {
        photos.push({
          bookmarkId: reference.bookmark.id,
          mediaId: item.id,
          mimeType: item.mimeType,
          url: item.url,
          referencedBy: bookmark.id,
        });
      }
    }
  }
  return photos;
}

function isUntagged(bookmark) {
  return (bookmark.tags ?? []).length === 0 && !bookmark.taggingReviewedAt;
}

function isReadyToTag(bookmark) {
  if (needsMediaFetch(bookmark)) return false;
  if (unreadPhotos(bookmark).length > 0) return false;
  for (const reference of bookmark.references ?? []) {
    if ((reference.bookmark?.media ?? []).some(photoNeedsReading)) return false;
  }
  return true;
}

function take(budget, text) {
  const value = text?.trim();
  if (!value || budget.remaining <= 0) return null;
  if (value.length <= budget.remaining) {
    budget.remaining -= value.length;
    return value;
  }
  if (budget.remaining < 4) return null;
  const slice = value.slice(0, budget.remaining - 3);
  budget.remaining = 0;
  return `${slice}...`;
}

function taggingContext(bookmark) {
  const budget = { remaining: CONTEXT_BUDGET };
  const content = take(budget, bookmark.content);
  const media = (bookmark.media ?? [])
    .map((item) => take(budget, item.text))
    .filter(Boolean);
  const references = [...(bookmark.references ?? [])]
    .sort((a, b) => Number(a.kind !== 'quote') - Number(b.kind !== 'quote'))
    .flatMap((reference) => {
      const referenceContent = take(budget, reference.bookmark?.content);
      const referenceMedia = (reference.bookmark?.media ?? [])
        .map((item) => take(budget, item.text))
        .filter(Boolean);
      if (!referenceContent && referenceMedia.length === 0) return [];
      return [
        {
          kind: reference.kind,
          ...(referenceContent ? { content: referenceContent } : {}),
          ...(referenceMedia.length > 0 ? { media: referenceMedia } : {}),
        },
      ];
    });

  return {
    id: bookmark.id,
    ...(content ? { content } : {}),
    ...(media.length > 0 ? { media } : {}),
    ...(references.length > 0 ? { references } : {}),
  };
}

function extensionFor(mimeType) {
  if (mimeType === 'image/png') return 'png';
  if (mimeType === 'image/webp') return 'webp';
  if (mimeType === 'image/gif') return 'gif';
  return 'jpg';
}

async function loadLibrary() {
  const [health, stats, list, tags] = await Promise.all([
    request('/health'),
    request('/api/bookmarks/llm-tagging/stats'),
    request('/api/bookmarks'),
    request('/api/tags'),
  ]);
  return {
    health,
    stats,
    bookmarks: list.bookmarks ?? [],
    tags: tags.tags ?? [],
  };
}

function pendingFetchIds(bookmarks) {
  const ids = new Set();
  for (const bookmark of bookmarks) {
    if (!needsMediaFetch(bookmark)) continue;
    ids.add(bookmark.id);
    for (const reference of bookmark.references ?? []) {
      if (reference.bookmark?.id) ids.add(reference.bookmark.id);
    }
  }
  return ids;
}

async function downloadPhoto(photo) {
  await fs.mkdir(WORK_DIR, { recursive: true });
  const filePath = path.join(WORK_DIR, `${photo.bookmarkId}-${photo.mediaId}.${extensionFor(photo.mimeType)}`);
  const response = await request(`/api/bookmarks/${photo.bookmarkId}/media/${photo.mediaId}/file`, {
    raw: true,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  });
  const bytes = Buffer.from(await response.arrayBuffer());
  await fs.writeFile(filePath, bytes);
  return filePath;
}

async function cmdStatus() {
  const library = await loadLibrary();
  const unread = [];
  const seen = new Set();
  for (const bookmark of library.bookmarks) {
    for (const photo of unreadPhotos(bookmark)) {
      const key = `${photo.bookmarkId}:${photo.mediaId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      unread.push(photo);
    }
  }
  const untagged = library.bookmarks.filter(isUntagged);
  const ready = untagged.filter(isReadyToTag);
  return {
    ok: library.health.status === 'ok',
    totalBookmarkCount: library.stats.totalBookmarkCount,
    totalUntaggedCount: library.stats.totalUntaggedCount,
    pendingFetchCount: library.bookmarks.filter(needsMediaFetch).length,
    pendingLongTextCount: library.bookmarks.filter((bookmark) => bookmark.source === 'x' && !bookmark.longTextResolvedAt).length,
    goneFromXCount: library.bookmarks.filter((bookmark) => bookmark.lookupUnavailable).length,
    unreadPhotoCount: unread.length,
    untaggedReadyCount: ready.length,
    untaggedBlockedCount: untagged.length - ready.length,
  };
}

async function cmdFetch() {
  return request('/api/bookmarks/media/fetch', { method: 'POST', timeoutMs: FETCH_TIMEOUT_MS });
}

/**
 * Look up full articles and threads in small batches until none are left, and download the images inside them.
 * When the lookup service refuses requests, waits and tries again a few times, then stops.
 * Also stops when a batch makes no progress.
 */
async function cmdLongText(args) {
  const limit = Number.isFinite(args.limit) && args.limit > 0 ? Math.min(args.limit, 500) : LONG_TEXT_BATCH;
  const total = {
    examined: 0,
    articles: 0,
    threads: 0,
    none: 0,
    unavailable: 0,
    inlineImagesDownloaded: 0,
    inlineImagesFailed: 0,
    remaining: 0,
    stopped: null,
    errors: [],
  };
  let previousRemaining = Infinity;
  let refusals = 0;
  for (;;) {
    const batch = await request('/api/bookmarks/long-text/fetch', {
      method: 'POST',
      body: { limit },
      timeoutMs: FETCH_TIMEOUT_MS,
    });
    for (const key of ['examined', 'articles', 'threads', 'none', 'unavailable']) total[key] += batch[key] ?? 0;
    total.inlineImagesDownloaded += batch.inlineImages?.downloaded ?? 0;
    total.inlineImagesFailed += batch.inlineImages?.failed ?? 0;
    total.errors.push(...(batch.errors ?? []));
    total.remaining = batch.remaining ?? 0;
    total.stopped = batch.stopped ?? null;
    console.error(`long-text: ${total.examined} examined, ${total.articles} articles, ${total.threads} threads, ${total.inlineImagesDownloaded} inline images, ${total.remaining} remaining`);
    if (total.remaining === 0) break;
    if (total.stopped) {
      refusals += 1;
      if (refusals > THROTTLE_RETRIES) break;
      console.error(`long-text: lookups refused, waiting ${THROTTLE_WAIT_MS / 60000} minutes (try ${refusals} of ${THROTTLE_RETRIES})`);
      await new Promise((resolve) => setTimeout(resolve, THROTTLE_WAIT_MS));
      continue;
    }
    refusals = 0;
    if (total.remaining >= previousRemaining) break;
    previousRemaining = total.remaining;
  }
  return total;
}

async function cmdPendingReads(args) {
  const scope = args.scope || 'all';
  if (!['all', 'untagged', 'tagged'].includes(scope)) {
    throw new Error('--scope must be untagged, tagged, or all');
  }
  const list = await request('/api/bookmarks');
  const bookmarks = list.bookmarks ?? [];
  const blockedIds = args.skipPendingFetch ? pendingFetchIds(bookmarks) : new Set();
  const photos = [];
  const seen = new Set();

  for (const bookmark of bookmarks) {
    const untagged = isUntagged(bookmark);
    if (scope === 'untagged' && !untagged) continue;
    if (scope === 'tagged' && untagged) continue;
    for (const photo of unreadPhotos(bookmark)) {
      if (blockedIds.has(photo.bookmarkId) || blockedIds.has(bookmark.id)) continue;
      const key = `${photo.bookmarkId}:${photo.mediaId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      photos.push(photo);
    }
  }

  const pending = [];
  for (const photo of photos) {
    const filePath = await downloadPhoto(photo);
    pending.push({ ...photo, filePath });
  }
  return { count: pending.length, workDir: WORK_DIR, photos: pending };
}

async function cmdSaveReading(args) {
  const bookmarkId = args._[1];
  const mediaId = args._[2];
  if (!bookmarkId || !mediaId || !args.textFile) {
    throw new Error('save-reading requires <bookmarkId> <mediaId> --text-file <path>');
  }
  const text = (await fs.readFile(args.textFile, 'utf8')).trim();
  return request(`/api/bookmarks/${bookmarkId}/media/${mediaId}/reading`, {
    method: 'POST',
    body: { text },
  });
}

async function cmdPendingTags(args) {
  const limit = Number.isFinite(args.limit) && args.limit > 0 ? Math.min(args.limit, 50) : TAG_LIMIT;
  const library = await loadLibrary();
  const untagged = library.bookmarks.filter(isUntagged);
  const ready = untagged.filter(isReadyToTag);
  const batch = ready.slice(0, limit);
  return {
    tags: library.tags.map((tag) => ({
      slug: tag.slug,
      description: tag.description || tag.name,
    })),
    bookmarkCount: batch.length,
    remainingReadyCount: Math.max(0, ready.length - batch.length),
    blockedCount: untagged.length - ready.length,
    bookmarks: batch.map(taggingContext),
  };
}

async function cmdApplyTags(args) {
  if (!args.file) throw new Error('apply-tags requires --file <path>');
  const llmResponse = await fs.readFile(args.file, 'utf8');
  return request('/api/bookmarks/llm-tagging/apply', {
    method: 'POST',
    body: { llmResponse },
    timeoutMs: 120_000,
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0];
  let result;
  if (command === 'status') result = await cmdStatus();
  else if (command === 'fetch') result = await cmdFetch();
  else if (command === 'long-text') result = await cmdLongText(args);
  else if (command === 'pending-reads') result = await cmdPendingReads(args);
  else if (command === 'save-reading') result = await cmdSaveReading(args);
  else if (command === 'pending-tags') result = await cmdPendingTags(args);
  else if (command === 'apply-tags') result = await cmdApplyTags(args);
  else {
    console.error(usage());
    process.exit(1);
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
