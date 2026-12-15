/**
 * Prompt Generation Service
 *
 * Generates prompts for LLM-based tag categorization
 */

import { prisma } from '../db/prismaClient';
import { logger } from '../utils/logger';
import { fetchBookmarkMedia } from './bookmarkMediaService';
import { readBookmarkImages, storedPhotoNeedsReading } from './mediaReadingService';
import { visionLlmTarget } from './llmService';

const CONTEXT_BUDGET = 2000;
const FETCH_GAP_MS = 1500;
const READ_GAP_MS = 2000;

/** Saved bookmarks only. Hidden quote and link targets are not categorized on their own. */
const taggableWhere = {
  deletedAt: null,
  savedDirectly: true,
};

const untaggedWhere = {
  ...taggableWhere,
  tags: { none: {} },
  taggingReviewedAt: null,
};

export interface TaggingPromptResult {
  prompt: string;
  bookmarkIds: string[];
  bookmarkCount: number;
  remainingCount: number;
  totalUntaggedCount: number;
  totalBookmarkCount: number;
  skippedCount: number;
  notice?: string;
}

const taggingBookmarkSelect = {
  id: true,
  source: true,
  content: true,
  mediaResolvedAt: true,
  referencesResolvedAt: true,
  media: {
    orderBy: { position: 'asc' as const },
    select: {
      kind: true,
      status: true,
      text: true,
      byteSize: true,
      storagePath: true,
      remoteUrl: true,
      error: true,
    },
  },
  referencesFrom: {
    select: {
      kind: true,
      toBookmark: {
        select: {
          id: true,
          deletedAt: true,
          content: true,
          media: {
            orderBy: { position: 'asc' as const },
            select: {
              kind: true,
              status: true,
              text: true,
              byteSize: true,
              storagePath: true,
            },
          },
        },
      },
    },
  },
};

type TaggingBookmark = Awaited<ReturnType<typeof loadTaggingBookmark>>;

async function loadTaggingBookmark(id: string) {
  return prisma.bookmark.findUniqueOrThrow({
    where: { id },
    select: taggingBookmarkSelect,
  });
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readingIds(bookmark: TaggingBookmark): string[] {
  const ids: string[] = [];
  if (bookmark.media.some(storedPhotoNeedsReading)) ids.push(bookmark.id);
  for (const reference of bookmark.referencesFrom) {
    if (reference.toBookmark.deletedAt) continue;
    if (reference.toBookmark.media.some(storedPhotoNeedsReading)) ids.push(reference.toBookmark.id);
  }
  return ids;
}

function needsMediaLookup(bookmark: TaggingBookmark): boolean {
  if (bookmark.source !== 'x') return false;
  const pendingMedia = bookmark.media.some(
    (row) =>
      (row.status !== 'stored' && row.status !== 'failed') ||
      (row.remoteUrl == null && row.status !== 'failed') ||
      (row.kind === 'video' && (row.error?.includes('250MB') ?? false))
  );
  return bookmark.referencesResolvedAt == null || bookmark.mediaResolvedAt == null || pendingMedia;
}

/**
 * Fetch missing media and linked posts, then read stored photos that have no text.
 * Bookmarks that still have an unread photo are left out so they are not tagged from the caption alone.
 */
async function prepareBookmarksForTagging(ids: string[]): Promise<string[]> {
  const ready: string[] = [];
  const imagesRead = new Set<string>();
  let visionBlocked = !visionLlmTarget();
  let nextSlot = 0;

  const waitTurn = async (gapMs: number) => {
    const now = Date.now();
    const start = Math.max(now, nextSlot);
    nextSlot = start + gapMs;
    if (start > now) await sleep(start - now);
  };

  for (const id of ids) {
    let bookmark: TaggingBookmark;
    try {
      bookmark = await loadTaggingBookmark(id);
    } catch (error) {
      logger.warn('Skipping bookmark that could not be loaded for tagging', { bookmarkId: id, error });
      continue;
    }

    if (needsMediaLookup(bookmark)) {
      try {
        await waitTurn(FETCH_GAP_MS);
        await fetchBookmarkMedia(id);
        bookmark = await loadTaggingBookmark(id);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Failed to unpack bookmark';
        logger.warn('Skipping bookmark that could not be unpacked', { bookmarkId: id, message });
        continue;
      }
    }

    const pendingReads = readingIds(bookmark).filter((readId) => !imagesRead.has(readId));
    if (pendingReads.length > 0 && visionBlocked) continue;
    let readingFailed = false;
    for (const readId of pendingReads) {
      if (visionBlocked) {
        readingFailed = true;
        break;
      }
      try {
        await waitTurn(READ_GAP_MS);
        const result = await readBookmarkImages(readId);
        imagesRead.add(readId);
        if (result.blocked) visionBlocked = true;
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Failed to read bookmark images';
        logger.warn('Skipping bookmark whose images could not be read', { bookmarkId: id, message });
        if (/maximum cost exceeds|in-flight requests|available credits/i.test(message)) visionBlocked = true;
        readingFailed = true;
        break;
      }
    }
    if (pendingReads.length > 0) bookmark = await loadTaggingBookmark(id);
    if (readingFailed || readingIds(bookmark).length > 0) continue;

    ready.push(id);
  }

  logger.info('Prepared bookmarks for tagging', {
    requested: ids.length,
    ready: ready.length,
    visionBlocked,
  });
  return ready;
}

function take(budget: { remaining: number }, text: string | null | undefined): string | null {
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

function taggingContext(bookmark: TaggingBookmark): Record<string, unknown> {
  const budget = { remaining: CONTEXT_BUDGET };
  const content = take(budget, bookmark.content);
  const media = bookmark.media
    .map((item) => take(budget, item.text))
    .filter((text): text is string => Boolean(text));
  const references = [...bookmark.referencesFrom]
    .sort((a, b) => Number(a.kind !== 'quote') - Number(b.kind !== 'quote'))
    .flatMap((reference) => {
      if (reference.toBookmark.deletedAt) return [];
      const referenceContent = take(budget, reference.toBookmark.content);
      const referenceMedia = reference.toBookmark.media
        .map((item) => take(budget, item.text))
        .filter((text): text is string => Boolean(text));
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

/**
 * Get total count of untagged bookmarks that haven't been reviewed yet
 */
export async function getUntaggedBookmarkCount(): Promise<number> {
  return await prisma.bookmark.count({ where: untaggedWhere });
}

/**
 * Get total count of all bookmarks
 */
export async function getTotalBookmarkCount(): Promise<number> {
  return await prisma.bookmark.count({ where: taggableWhere });
}

/**
 * Generate a prompt for LLM-based tag categorization
 */
export async function generateTaggingPrompt(
  bookmarkLimit: number = 20
): Promise<TaggingPromptResult> {
  try {
    // Get all tags from the database (not just defaults)
    const tagsFromDb = await prisma.tag.findMany({
      select: { slug: true, name: true, description: true },
      orderBy: { slug: 'asc' },
    });

    const candidates = await prisma.bookmark.findMany({
      where: untaggedWhere,
      take: bookmarkLimit,
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    });

    if (candidates.length === 0) {
      throw new Error('No untagged bookmarks found');
    }

    const readyIds = await prepareBookmarksForTagging(candidates.map((bookmark) => bookmark.id));
    const loaded = await Promise.all(readyIds.map((id) => loadTaggingBookmark(id)));
    const bookmarks = loaded.map(taggingContext);

    // Get total counts
    const totalUntagged = await getUntaggedBookmarkCount();
    const totalBookmarks = await getTotalBookmarkCount();
    const remainingCount = Math.max(0, totalUntagged - readyIds.length);
    const skippedCount = candidates.length - readyIds.length;

    if (readyIds.length === 0) {
      return {
        prompt: '',
        bookmarkIds: [],
        bookmarkCount: 0,
        remainingCount: totalUntagged,
        totalUntaggedCount: totalUntagged,
        totalBookmarkCount: totalBookmarks,
        skippedCount,
        notice: 'These bookmarks still need image readings before they can be categorized.',
      };
    }

    // Build the prompt with structured JSON format (use current DB tags)
    const availableTagsJson = JSON.stringify(
      tagsFromDb.map((tag) => ({
        slug: tag.slug,
        description: tag.description || tag.name,
      })),
      null,
      2
    );

    const bookmarksJson = JSON.stringify(bookmarks, null, 2);

    const prompt = `You are helping categorize bookmarks by analyzing their content.

Each bookmark may include content (the caption), media (text read from images, or video subtitles), and references (quoted or linked posts, with their own content and media).

AVAILABLE TAGS (JSON format):
${availableTagsJson}

BOOKMARKS TO CATEGORIZE (JSON format):
${bookmarksJson}

INSTRUCTIONS:
1. Analyze each bookmark's caption, media text, and quoted or linked posts
2. Assign one or more relevant tags from the available tags list above using the tag slug
3. Only assign tags that are clearly relevant - it's better to be conservative
4. Format your response as a JSON array of objects, where each object has:
   - "bookmarkId": The bookmark ID (must match exactly from the list above)
   - "tags": An array of tag slugs (e.g., ["coding", "programming"])

RESPONSE FORMAT (JSON):
[
  {
    "bookmarkId": "bookmark-id-1",
    "tags": ["tag-slug-1", "tag-slug-2"]
  },
  {
    "bookmarkId": "bookmark-id-2",
    "tags": ["tag-slug-3"]
  }
]

IMPORTANT: 
- Return ONLY the JSON array, no additional text or markdown formatting
- Use the exact bookmark IDs from the "id" field in the BOOKMARKS TO CATEGORIZE section
- Use the exact tag slugs from the "slug" field in the AVAILABLE TAGS section
- If a bookmark doesn't clearly match any tag, include it with an empty tags array: []

Now analyze the bookmarks and provide your response:`;

    logger.info('Generated tagging prompt', {
      bookmarkCount: readyIds.length,
      remainingCount,
      totalUntagged: totalUntagged,
      totalBookmarks,
      tagCount: tagsFromDb.length,
      skippedCount,
    });

    return {
      prompt,
      bookmarkIds: readyIds,
      bookmarkCount: readyIds.length,
      remainingCount,
      totalUntaggedCount: totalUntagged,
      totalBookmarkCount: totalBookmarks,
      skippedCount,
    };
  } catch (error) {
    logger.error('Error generating tagging prompt', { error });
    throw error;
  }
}

/**
 * Parse LLM response and extract bookmark-tag mappings
 */
export interface ParsedTaggingResponse {
  bookmarkId: string;
  tagSlugs: string[];
}

export function parseTaggingResponse(llmResponse: string): ParsedTaggingResponse[] {
  try {
    // Try to extract JSON from the response (might have markdown code blocks or extra text)
    let jsonText = llmResponse.trim();

    // Remove markdown code blocks if present
    const codeBlockMatch = jsonText.match(/```(?:json)?\s*(\[[\s\S]*?\])\s*```/);
    if (codeBlockMatch) {
      jsonText = codeBlockMatch[1];
    }

    // Try to find JSON array in the text
    const jsonArrayMatch = jsonText.match(/\[[\s\S]*\]/);
    if (jsonArrayMatch) {
      jsonText = jsonArrayMatch[0];
    }

    // Parse JSON
    const parsed = JSON.parse(jsonText);

    if (!Array.isArray(parsed)) {
      throw new Error('Response must be a JSON array');
    }

    // Validate and normalize the response
    const results: ParsedTaggingResponse[] = [];

    for (const item of parsed) {
      if (!item.bookmarkId) {
        logger.warn('Skipping item without bookmarkId', { item });
        continue;
      }

      const tagSlugs = Array.isArray(item.tags) ? item.tags : [];

      // Validate tag slugs are strings
      const validTagSlugs = tagSlugs.filter(
        (slug: unknown): slug is string => typeof slug === 'string' && slug.length > 0
      );

      results.push({
        bookmarkId: String(item.bookmarkId),
        tagSlugs: validTagSlugs,
      });
    }

    logger.info('Parsed LLM tagging response', {
      resultCount: results.length,
      totalTags: results.reduce((sum, r) => sum + r.tagSlugs.length, 0),
    });

    return results;
  } catch (error) {
    logger.error('Error parsing LLM tagging response', { error, response: llmResponse });
    throw new Error(
      `Failed to parse LLM response: ${error instanceof Error ? error.message : 'Unknown error'}`
    );
  }
}

