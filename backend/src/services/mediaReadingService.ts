import fs from 'node:fs/promises';
import { BookmarkMedia } from '@prisma/client';
import { prisma } from '../db/prismaClient';
import { serializeBookmarkMedia, SerializedBookmarkMedia } from '../serializers/bookmarkMediaSerializer';
import { logger } from '../utils/logger';
import { getStoredMediaFile, MediaRequestError } from './bookmarkMediaService';
import { chatCompletion, visionLlmTarget } from './llmService';
import { reindexBookmarkAndReferencersSafely } from './searchIndexService';

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

const READING_PROMPT = `You read images saved from social posts.
If the image is mostly text, such as a screenshot of writing, a slide, or a document, transcribe it as Markdown. Keep paragraph breaks. Use Markdown headings for visible headings. Render highlighted or emphasized text as **bold**. Do not describe the screenshot.
If the image is not mostly text, reply with one short sentence describing what it shows.
Do not add a preamble.`;

export interface ImageReadingResult {
  media: SerializedBookmarkMedia[];
  read: number;
  failed: number;
  /** The provider refused the request for lack of credit. Further images were not sent. */
  blocked: boolean;
}

export function storedPhotoNeedsReading(item: {
  kind: string;
  status: string;
  text: string | null;
  byteSize: number | null;
  storagePath: string | null;
}): boolean {
  if (item.kind !== 'photo' || item.status !== 'stored' || !item.storagePath || item.text) return false;
  return (item.byteSize ?? 0) <= MAX_IMAGE_BYTES;
}

function visionReadBlocked(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /maximum cost exceeds|in-flight requests|available credits/i.test(message);
}

export async function readBookmarkImages(bookmarkId: string): Promise<ImageReadingResult> {
  const target = visionLlmTarget();
  if (!target) {
    throw new MediaRequestError(
      'LLM is not configured. Set LLM_ENABLED, LLM_API_BASE_URL, LLM_MODEL, and LLM_API_KEY.',
      400
    );
  }

  const bookmark = await prisma.bookmark.findUnique({
    where: { id: bookmarkId },
    include: { media: { orderBy: { position: 'asc' } } },
  });
  if (!bookmark || bookmark.deletedAt) throw new MediaRequestError('Bookmark not found', 404);

  const hasStoredPhoto = bookmark.media.some((item) => item.kind === 'photo' && item.status === 'stored');
  if (!hasStoredPhoto) throw new MediaRequestError('No stored images to read', 400);

  let read = 0;
  let failed = 0;
  let blocked = false;
  const updated: BookmarkMedia[] = [];
  for (const item of bookmark.media) {
    if (blocked) {
      updated.push(item);
      continue;
    }
    if (item.kind !== 'photo' || item.status !== 'stored' || !item.storagePath || item.text) {
      updated.push(item);
      continue;
    }
    if ((item.byteSize ?? 0) > MAX_IMAGE_BYTES) {
      failed += 1;
      updated.push(item);
      continue;
    }
    try {
      const file = await getStoredMediaFile(bookmark.id, item.id);
      const bytes = await fs.readFile(file.absolutePath);
      if (bytes.byteLength > MAX_IMAGE_BYTES) {
        failed += 1;
        updated.push(item);
        continue;
      }
      const dataUrl = `data:${file.mimeType};base64,${bytes.toString('base64')}`;
      const text = await chatCompletion(
        [
          { role: 'system', content: READING_PROMPT },
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Read this image.' },
              { type: 'image_url', image_url: { url: dataUrl } },
            ],
          },
        ],
        { maxTokens: 4096, temperature: 0.1, timeoutMs: 180_000, target }
      );
      if (!text) {
        failed += 1;
        updated.push(item);
        continue;
      }
      const saved = await prisma.bookmarkMedia.update({
        where: { id: item.id },
        data: { text: text.slice(0, 50_000), textSource: 'vision' },
      });
      read += 1;
      updated.push(saved);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to read bookmark image';
      logger.error('Failed to read bookmark image', { bookmarkId, mediaId: item.id, message });
      failed += 1;
      updated.push(item);
      if (visionReadBlocked(error)) blocked = true;
    }
  }

  if (read > 0) await reindexBookmarkAndReferencersSafely(bookmarkId);

  return { media: updated.map(serializeBookmarkMedia), read, failed, blocked };
}

/**
 * Store a transcript that was produced outside the vision model.
 * Existing text is left unchanged so a retry cannot overwrite a reading.
 */
export async function saveBookmarkMediaReading(
  bookmarkId: string,
  mediaId: string,
  text: string
): Promise<SerializedBookmarkMedia> {
  const bookmark = await prisma.bookmark.findUnique({
    where: { id: bookmarkId },
    select: { id: true, deletedAt: true },
  });
  if (!bookmark || bookmark.deletedAt) throw new MediaRequestError('Bookmark not found', 404);

  const media = await prisma.bookmarkMedia.findFirst({
    where: { id: mediaId, bookmarkId },
  });
  if (!media) throw new MediaRequestError('Media not found', 404);
  if (media.kind !== 'photo' || media.status !== 'stored' || !media.storagePath) {
    throw new MediaRequestError('Only stored photos can be given a reading', 400);
  }
  if ((media.byteSize ?? 0) > MAX_IMAGE_BYTES) {
    throw new MediaRequestError('Image is too large to read', 400);
  }
  if (media.text) return serializeBookmarkMedia(media);

  const saved = await prisma.bookmarkMedia.update({
    where: { id: media.id },
    data: { text: text.slice(0, 50_000), textSource: 'vision' },
  });
  await reindexBookmarkAndReferencersSafely(bookmarkId);
  return serializeBookmarkMedia(saved);
}
