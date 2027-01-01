import express, { Request, Response } from 'express';
import { fetchUrlContent } from '../services/urlFetcher';
import { createBookmarkIfNotExists, findExistingBookmark, updateBookmark, isDeletedAuthor } from '../utils/deduplication';
import { logger } from '../utils/logger';
import { prisma } from '../db/prismaClient';
import { config } from '../config/env';
import {
  getBookmarkTags,
  addTagToBookmark,
  removeTagFromBookmark,
  getTagBySlug,
} from '../services/tagService';
import {
  fetchBookmarkMedia,
  fetchMissingXMedia,
  getStoredMediaFile,
  incomingMediaNeedsSave,
  incomingReferencesNeedSave,
  linkIncomingReferences,
  MediaRequestError,
  upsertBookmarkMedia,
} from '../services/bookmarkMediaService';
import { readBookmarkImages, saveBookmarkMediaReading } from '../services/mediaReadingService';
import { fetchBookmarkLongText, fetchMissingLongText } from '../services/bookmarkLongTextService';
import { bookmarkListInclude, serializeBookmark } from '../serializers/bookmarkSerializer';
import { searchBookmarks } from '../services/searchService';
import { reindexBookmarkAndReferencersSafely } from '../services/searchIndexService';
import {
  bookmarkMediaListSchema,
  bookmarkMediaReadingSchema,
  bookmarkReferenceListSchema,
  longTextFetchSchema,
} from '../validators/schemas';

const router = express.Router();

/**
 * POST /api/bookmarks/url
 * Fetch content from a custom URL and save it
 */
router.post('/url', async (req: Request, res: Response) => {
  try {
    const { url } = req.body;

    if (!url || typeof url !== 'string') {
      return res.status(400).json({
        success: false,
        error: 'URL is required and must be a string',
      });
    }

    logger.info('Fetching URL content via API', { url });
    const fetchedContent = await fetchUrlContent(url);

    const bookmark = await createBookmarkIfNotExists({
      source: 'url',
      externalId: null,
      url: fetchedContent.url,
      content: fetchedContent.content,
    });

    return res.json({
      success: true,
      bookmark,
    });
  } catch (error) {
    logger.error('Error in POST /api/bookmarks/url', error);
    return res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Failed to fetch URL content',
    });
  }
});

/** Item shape used when extracting bookmark source/url (e.g. from bulk body or platform payload) */
interface BookmarkItemLike {
  platform?: string;
  url?: string | null;
  author?: string | null;
}

/**
 * Normalize author string by removing leading '@' if present
 */
function normalizeAuthor(author: string | null | undefined): string | null {
  if (!author) return null;
  return author.replace(/^@+/, '').trim() || null;
}

/** The handle in an X post URL, for a post the page gave no author for. */
function authorFromXUrl(url: string | null): string | null {
  const handle = url?.match(/^https?:\/\/(?:www\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})\/status\/\d+/i)?.[1];
  if (!handle || handle.toLowerCase() === 'i') return null;
  return handle;
}

/**
 * Helper function to extract external ID and source from an item
 * Matches the logic used in bulk save endpoint
 */
function extractBookmarkData(item: BookmarkItemLike): { source: string; externalId: string | null; url: string | null } {
  let externalId: string | null = null;
  let source = 'url';
  let match: RegExpMatchArray | null = null;

  if (!item.url) {
    throw new Error('URL is required');
  }

  switch (item.platform) {
    case 'x':
      source = 'x';
      match = item.url.match(/\/status\/(\d+)/) || item.url.match(/x\.com\/\w+\/status\/(\d+)/);
      if (match) {
        externalId = match[1];
      }
      break;
    case 'reddit':
      source = 'reddit';
      match = item.url.match(/^https?:\/\/(?:www\.)?reddit\.com\/r\/([^/]+)\/comments\/([^/]+)(?:\/[^/]+)?(?:\/comment\/([^/?#]+))?\/?(?:[?#].*)?$/i);
      if (match) {
        const [, subreddit, postId, commentId] = match;
        externalId = `${subreddit}-${postId}${commentId ? `-${commentId}` : ''}`;
      }
      break;
    case 'linkedin':
      source = 'linkedin';
      match = item.url.match(/^https?:\/\/(?:www\.)?linkedin\.com\/feed\/update\/([^/]+)/);
      if (match) {
        externalId = match[1];
      }
      break;
    default:
      source = 'url';
      externalId = item.url;
      break;
  }

  if (!externalId) {
    throw new Error('External ID is required');
  }

  return {
    source,
    externalId,
    url: item.url || null,
  };
}

/**
 * POST /api/bookmarks/check-duplicates
 * Check which items in the provided array are duplicates or have changed
 *
 * Body: Array of bookmark items with platform, url, text, author, timestamp, etc.
 * Returns: Object with duplicateIndices and changedIndices arrays
 */
router.post('/check-duplicates', async (req: Request, res: Response) => {
  try {
    const items = req.body;

    if (!Array.isArray(items)) {
      return res.status(400).json({
        success: false,
        error: 'Body must be an array of bookmark items',
      });
    }

    logger.info('Checking for duplicates and changes', { count: items.length });

    const duplicateIndices: number[] = [];
    const changedIndices: number[] = [];
    const mediaIndices: number[] = [];
    const referenceIndices: number[] = [];
    const changeDetails: Record<number, {
      fields: string[];
      existingContent?: string | null;
      existingAuthor?: string | null;
      newContent?: string | null;
      newAuthor?: string | null;
    }> = {};

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const { source, externalId, url } = extractBookmarkData(item);

      // Check if this bookmark already exists
      const existing = await findExistingBookmark({
        source,
        externalId,
        url,
      });

      if (existing) {
        // Check if anything has changed
        const newContent = item.text || null;
        // A post saved without an author takes the handle from its URL.
        const newAuthor =
          normalizeAuthor(item.author) ?? (source === 'x' && !existing.author ? authorFromXUrl(url) : null);

        const contentChanged =
          comparableContent(newContent) !== null &&
          comparableContent(newContent) !== comparableContent(existing.content);
        // Ignore author changes when new author is [deleted] (preserve existing author)
        const authorChanged = newAuthor !== null && existing.author !== newAuthor && !isDeletedAuthor(newAuthor);
        const promoted = existing.savedDirectly === false;

        if (contentChanged || authorChanged || promoted) {
          changedIndices.push(i);
          const changedFields: string[] = [];
          if (contentChanged) changedFields.push('content');
          if (authorChanged) changedFields.push('author');
          if (promoted) changedFields.push('library');
          changeDetails[i] = {
            fields: changedFields,
            existingContent: existing.content || null,
            existingAuthor: existing.author || null,
            newContent: newContent,
            newAuthor: newAuthor,
          };
        } else {
          duplicateIndices.push(i);
          if (await mediaStillNeeded(existing.id, item.media)) mediaIndices.push(i);
          if (await referencesStillNeeded(existing.id, existing.externalId, item.references)) {
            referenceIndices.push(i);
          }
        }
      }
    }

    return res.json({
      success: true,
      duplicateIndices,
      changedIndices,
      changeDetails,
      duplicateCount: duplicateIndices.length,
      changedCount: changedIndices.length,
      mediaIndices,
      referenceIndices,
    });
  } catch (error) {
    logger.error('Error checking for duplicates and changes', error);
    return res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Failed to check for duplicates',
    });
  }
});

/**
 * POST /api/bookmarks/bulk
 * Bulk save multiple bookmarks
 *
 * Body: Array of bookmark items with platform, url, text, author, etc.
 */
router.post('/bulk', async (req: Request, res: Response) => {
  try {
    const items = req.body;

    if (!Array.isArray(items)) {
      return res.status(400).json({
        success: false,
        error: 'Body must be an array of bookmark items',
      });
    }

    logger.info('Bulk saving bookmarks', { count: items.length });

    const savedBookmarks = [];
    const errors: Array<{ item: unknown; error: string }> = [];

    for (const item of items) {
      try {
        // Extract external ID and source from item
        const { source, externalId, url } = extractBookmarkData(item);

        // Parse sourceCreatedAt from timestamp if provided
        const sourceCreatedAt = item.timestamp ? new Date(item.timestamp) : null;

        // Normalize author (strip leading '@')
        const pageAuthor = normalizeAuthor(item.author);
        // The handle in the URL stands in only when neither the page nor the stored bookmark has an author.
        const urlAuthor = source === 'x' ? authorFromXUrl(url) : null;

        // Check if bookmark exists
        const existing = await findExistingBookmark({
          source,
          externalId,
          url,
        });

        let bookmark;
        if (existing) {
          const incomingText = typeof item.text === 'string' && item.text.trim() ? item.text : null;
          bookmark = await updateBookmark(existing.id, {
            content: incomingText ?? (existing.content ? undefined : null),
            sourceCreatedAt: sourceCreatedAt || undefined,
            author: pageAuthor ?? (existing.author ? undefined : urlAuthor ?? undefined),
          }, { reindex: false });
          if (!existing.savedDirectly) {
            bookmark = await prisma.bookmark.update({
              where: { id: bookmark.id },
              data: { savedDirectly: true },
            });
          }
        } else {
          bookmark = await createBookmarkIfNotExists({
            source,
            externalId,
            url,
            content: item.text || null,
            sourceCreatedAt,
            author: pageAuthor ?? urlAuthor,
          }, { reindex: false });
        }

        if (source === 'x' && !bookmark.deletedAt) {
          const incoming = readIncomingMedia(item.media);
          if (incoming.length > 0) {
            await upsertBookmarkMedia(bookmark.id, incoming);
          }
          const references = readIncomingReferences(item.references);
          if (references.length > 0) {
            await linkIncomingReferences(bookmark.id, bookmark.externalId, references);
          }
        }

        if (!bookmark.deletedAt) await reindexBookmarkAndReferencersSafely(bookmark.id);

        savedBookmarks.push(bookmark);
      } catch (error) {
        logger.error('Error saving bookmark item', { item, error });
        errors.push({
          item,
          error: error instanceof Error ? error.message : 'Unknown error',
        });
      }
    }

    return res.json({
      success: true,
      saved: savedBookmarks.length,
      failed: errors.length,
      bookmarks: savedBookmarks,
      errors: errors.length > 0 ? errors : undefined,
    });
  } catch (error) {
    logger.error('Error in POST /api/bookmarks/bulk', error);
    return res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Failed to save bookmarks',
    });
  }
});

function comparableContent(text: string | null): string | null {
  if (!text) return null;
  const normalized = text.replace(/\r\n/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/[ \t]{2,}/g, ' ').trim();
  return normalized || null;
}

async function mediaStillNeeded(bookmarkId: string, media: unknown): Promise<boolean> {
  if (media == null) return false;
  const parsed = bookmarkMediaListSchema.safeParse(media);
  if (!parsed.success) return true;
  return incomingMediaNeedsSave(bookmarkId, parsed.data);
}

async function referencesStillNeeded(bookmarkId: string, ownExternalId: string | null, references: unknown): Promise<boolean> {
  if (references == null) return false;
  const parsed = bookmarkReferenceListSchema.safeParse(references);
  if (!parsed.success) return true;
  return incomingReferencesNeedSave(bookmarkId, ownExternalId, parsed.data);
}

function readIncomingMedia(media: unknown) {
  if (media == null) return [];
  const parsed = bookmarkMediaListSchema.safeParse(media);
  if (!parsed.success) throw new Error('Invalid media payload');
  return parsed.data;
}

function readIncomingReferences(references: unknown) {
  if (references == null) return [];
  const parsed = bookmarkReferenceListSchema.safeParse(references);
  if (!parsed.success) throw new Error('Invalid references payload');
  return parsed.data;
}

function sendMediaError(res: Response, error: unknown, fallback: string) {
  if (error instanceof MediaRequestError) {
    return res.status(error.statusCode).json({ success: false, error: error.message });
  }
  logger.error(fallback, error);
  return res.status(500).json({ success: false, error: fallback });
}

/**
 * POST /api/bookmarks/media/fetch
 * Resolve and download media for X bookmarks that do not have stored files yet.
 */
router.post('/media/fetch', async (_req: Request, res: Response) => {
  try {
    const result = await fetchMissingXMedia();
    return res.json({ success: true, ...result });
  } catch (error) {
    return sendMediaError(res, error, 'Failed to fetch media');
  }
});

/**
 * POST /api/bookmarks/:id/media/fetch
 * Resolve and download media for one X bookmark.
 */
router.post('/:id/media/fetch', async (req: Request, res: Response) => {
  try {
    const result = await fetchBookmarkMedia(req.params.id, { force: true });
    return res.json({
      success: true,
      media: result.media,
      downloaded: result.downloaded,
      failed: result.failed,
      unavailable: result.unavailable,
      references: result.references,
      content: result.content,
    });
  } catch (error) {
    return sendMediaError(res, error, 'Failed to fetch media');
  }
});

/**
 * POST /api/bookmarks/long-text/fetch
 * Look up the full article or thread for X bookmarks not checked yet. Body: { limit? }.
 */
router.post('/long-text/fetch', async (req: Request, res: Response) => {
  try {
    const parsed = longTextFetchSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({ success: false, error: 'limit must be a whole number from 1 to 500' });
    }
    const result = await fetchMissingLongText({ limit: parsed.data.limit });
    return res.json({ success: true, ...result });
  } catch (error) {
    return sendMediaError(res, error, 'Failed to fetch long text');
  }
});

/**
 * POST /api/bookmarks/:id/long-text/fetch
 * Look up the full article or thread for one X bookmark again.
 */
router.post('/:id/long-text/fetch', async (req: Request, res: Response) => {
  try {
    const result = await fetchBookmarkLongText(req.params.id, { force: true });
    return res.json({ success: true, ...result });
  } catch (error) {
    return sendMediaError(res, error, 'Failed to fetch long text');
  }
});

/**
 * POST /api/bookmarks/:id/media/read
 * Read stored images into Markdown. Skips images that already have text.
 */
router.post('/:id/media/read', async (req: Request, res: Response) => {
  try {
    const result = await readBookmarkImages(req.params.id);
    return res.json({ success: true, media: result.media, read: result.read, failed: result.failed });
  } catch (error) {
    return sendMediaError(res, error, 'Failed to read images');
  }
});

/**
 * POST /api/bookmarks/:id/media/:mediaId/reading
 * Store a transcript produced outside the configured vision model.
 */
router.post('/:id/media/:mediaId/reading', async (req: Request, res: Response) => {
  try {
    const parsed = bookmarkMediaReadingSchema.safeParse(req.body);
    if (!parsed.success) {
      const first = parsed.error.flatten().fieldErrors;
      const message = Object.values(first).flat().join(' ') || 'Validation failed';
      return res.status(400).json({ success: false, error: message });
    }

    const media = await saveBookmarkMediaReading(req.params.id, req.params.mediaId, parsed.data.text);
    return res.json({ success: true, media });
  } catch (error) {
    return sendMediaError(res, error, 'Failed to save image reading');
  }
});

/**
 * GET /api/bookmarks/:id/media/:mediaId/file
 * Stream a stored media file.
 */
router.get('/:id/media/:mediaId/file', async (req: Request, res: Response) => {
  try {
    const file = await getStoredMediaFile(req.params.id, req.params.mediaId);
    res.setHeader('Content-Type', file.mimeType);
    res.setHeader('Cache-Control', 'private, max-age=86400');
    return res.sendFile(file.absolutePath, (err) => {
      if (err && !res.headersSent) {
        res.status(404).json({ success: false, error: 'Media not found' });
      }
    });
  } catch (error) {
    return sendMediaError(res, error, 'Failed to read media');
  }
});

/**
 * GET /api/bookmarks
 * Get all bookmarks with optional filtering by source or tags
 */
router.get('/', async (req: Request, res: Response) => {
  try {
    const { source, tags, q, untagged } = req.query;
    const query = typeof q === 'string' ? q.trim() : '';
    const untaggedOnly = untagged === 'true' || untagged === '1';
    const tagSlugs = tags
      ? (tags as string).split(',').map((tag) => tag.trim()).filter(Boolean)
      : undefined;

    const where: {
      source?: string;
      savedDirectly: true;
      tags?: { some: { tag: { slug: { in: string[] } } } } | { none: Record<string, never> };
      deletedAt?: null;
      id?: { in: string[] };
    } = {
      deletedAt: null,
      savedDirectly: true,
    };

    if (source && typeof source === 'string') {
      where.source = source;
    }

    if (!query && untaggedOnly) {
      where.tags = { none: {} };
    } else if (tagSlugs && tagSlugs.length > 0) {
      where.tags = {
        some: {
          tag: {
            slug: {
              in: tagSlugs,
            },
          },
        },
      };
    }

    let searchOrder: Awaited<ReturnType<typeof searchBookmarks>> | null = null;
    if (query) {
      searchOrder = await searchBookmarks(query, {
        source: typeof source === 'string' ? source : undefined,
        tagSlugs: untaggedOnly ? undefined : tagSlugs,
        untagged: untaggedOnly,
      });
      where.id = { in: searchOrder.map((hit) => hit.bookmarkId) };
      if (searchOrder.length === 0) {
        return res.json({ success: true, count: 0, bookmarks: [] });
      }
    }

    const bookmarks = await prisma.bookmark.findMany({
      where,
      include: bookmarkListInclude,
      orderBy: {
        createdAt: 'desc',
      },
    });

    const byId = new Map(searchOrder?.map((hit) => [hit.bookmarkId, hit]) ?? []);
    const ordered = searchOrder
      ? searchOrder
          .map((hit) => bookmarks.find((bookmark) => bookmark.id === hit.bookmarkId))
          .filter((bookmark): bookmark is NonNullable<typeof bookmark> => Boolean(bookmark))
      : bookmarks;

    const bookmarksWithTags = ordered.map((bookmark) =>
      serializeBookmark(bookmark, byId.get(bookmark.id))
    );

    return res.json({
      success: true,
      count: bookmarksWithTags.length,
      bookmarks: bookmarksWithTags,
    });
  } catch (error) {
    logger.error('Error in GET /api/bookmarks', error);
    return res.status(500).json({
      success: false,
      error: 'Failed to fetch bookmarks',
    });
  }
});

/**
 * DELETE /api/bookmarks/:id
 * Soft delete a bookmark (sets deletedAt timestamp)
 */
router.delete('/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    const bookmark = await prisma.bookmark.findUnique({
      where: { id },
    });

    if (!bookmark) {
      return res.status(404).json({
        success: false,
        error: 'Bookmark not found',
      });
    }

    if (bookmark.deletedAt) {
      return res.status(400).json({
        success: false,
        error: 'Bookmark is already deleted',
      });
    }

    const deleted = await prisma.bookmark.update({
      where: { id },
      data: {
        deletedAt: new Date(),
      },
    });

    await reindexBookmarkAndReferencersSafely(id);

    logger.info('Soft deleted bookmark', { id });

    return res.json({
      success: true,
      bookmark: deleted,
    });
  } catch (error) {
    logger.error('Error deleting bookmark', error);
    return res.status(500).json({
      success: false,
      error: 'Failed to delete bookmark',
    });
  }
});

/**
 * GET /api/bookmarks/:id/tags
 * Get all tags for a specific bookmark
 */
router.get('/:id/tags', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    const bookmark = await prisma.bookmark.findUnique({
      where: { id },
    });

    if (!bookmark) {
      return res.status(404).json({
        success: false,
        error: 'Bookmark not found',
      });
    }

    const tags = await getBookmarkTags(id);

    return res.json({
      success: true,
      count: tags.length,
      tags,
    });
  } catch (error) {
    logger.error('Error in GET /api/bookmarks/:id/tags', error);
    return res.status(500).json({
      success: false,
      error: 'Failed to fetch bookmark tags',
    });
  }
});

/**
 * POST /api/bookmarks/:id/tags
 * Add tag(s) to a bookmark
 */
router.post('/:id/tags', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { tagId, tagSlug } = req.body;

    if (!tagId && !tagSlug) {
      return res.status(400).json({
        success: false,
        error: 'Either tagId or tagSlug must be provided',
      });
    }

    const bookmark = await prisma.bookmark.findUnique({
      where: { id },
    });

    if (!bookmark) {
      return res.status(404).json({
        success: false,
        error: 'Bookmark not found',
      });
    }

    let finalTagId = tagId;
    if (tagSlug && !tagId) {
      const tag = await getTagBySlug(tagSlug);
      if (!tag) {
        return res.status(404).json({
          success: false,
          error: 'Tag not found',
        });
      }
      finalTagId = tag.id;
    }

    const bookmarkTag = await addTagToBookmark(id, finalTagId, false);

    return res.json({
      success: true,
      bookmarkTag,
    });
  } catch (error) {
    logger.error('Error in POST /api/bookmarks/:id/tags', error);
    return res.status(500).json({
      success: false,
      error: 'Failed to add tag to bookmark',
    });
  }
});

/**
 * DELETE /api/bookmarks/:id/tags/:tagId
 * Remove a tag from a bookmark
 */
router.delete('/:id/tags/:tagId', async (req: Request, res: Response) => {
  try {
    const { id, tagId } = req.params;

    const bookmark = await prisma.bookmark.findUnique({
      where: { id },
    });

    if (!bookmark) {
      return res.status(404).json({
        success: false,
        error: 'Bookmark not found',
      });
    }

    const removed = await removeTagFromBookmark(id, tagId);

    if (!removed) {
      return res.status(404).json({
        success: false,
        error: 'Tag not found on bookmark',
      });
    }

    return res.json({
      success: true,
      message: 'Tag removed from bookmark',
    });
  } catch (error) {
    logger.error('Error in DELETE /api/bookmarks/:id/tags/:tagId', error);
    return res.status(500).json({
      success: false,
      error: 'Failed to remove tag from bookmark',
    });
  }
});

/**
 * GET /api/bookmarks/llm-tagging/stats
 * Get statistics about tagging progress (without generating a prompt)
 */
router.get('/llm-tagging/stats', async (_req: Request, res: Response) => {
  try {
    const { getUntaggedBookmarkCount, getTotalBookmarkCount } = await import('../services/promptGeneration');
    const { isLLMConfigured } = await import('../services/llmService');

    const totalUntagged = await getUntaggedBookmarkCount();
    const totalBookmarks = await getTotalBookmarkCount();

    return res.json({
      success: true,
      totalUntaggedCount: totalUntagged,
      totalBookmarkCount: totalBookmarks,
      llmBookmarkCategorizationUrl: config.llmBookmarkCategorizationUrl,
      llmEnabled: isLLMConfigured(),
    });
  } catch (error) {
    logger.error('Error getting tagging stats', error);
    return res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Failed to get tagging stats',
    });
  }
});

/**
 * GET /api/bookmarks/llm-tagging/prompt
 * Generate a prompt for LLM-based tag categorization
 */
router.get('/llm-tagging/prompt', async (req: Request, res: Response) => {
  try {
    const limit = parseInt(req.query.limit as string) || 20;
    const { generateTaggingPrompt } = await import('../services/promptGeneration');

    const result = await generateTaggingPrompt(limit);

    return res.json({
      success: true,
      prompt: result.prompt,
      bookmarkIds: result.bookmarkIds,
      bookmarkCount: result.bookmarkCount,
      remainingCount: result.remainingCount,
      totalUntaggedCount: result.totalUntaggedCount,
      totalBookmarkCount: result.totalBookmarkCount,
      skippedCount: result.skippedCount,
      notice: result.notice,
    });
  } catch (error) {
    // Handle the case where there are no untagged bookmarks
    if (error instanceof Error && error.message === 'No untagged bookmarks found') {
      // Still return stats even when no bookmarks to tag
      const { getUntaggedBookmarkCount, getTotalBookmarkCount } = await import('../services/promptGeneration');
      const totalUntagged = await getUntaggedBookmarkCount();
      const totalBookmarks = await getTotalBookmarkCount();

      return res.json({
        success: true,
        prompt: '',
        bookmarkIds: [],
        bookmarkCount: 0,
        remainingCount: totalUntagged,
        totalUntaggedCount: totalUntagged,
        totalBookmarkCount: totalBookmarks,
      });
    }

    logger.error('Error generating tagging prompt', error);
    return res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Failed to generate tagging prompt',
    });
  }
});

/**
 * POST /api/bookmarks/llm-tagging/apply
 * Apply tags from LLM response (manual paste workflow)
 */
router.post('/llm-tagging/apply', async (req: Request, res: Response) => {
  try {
    const { llmResponse } = req.body;

    if (!llmResponse || typeof llmResponse !== 'string') {
      return res.status(400).json({
        success: false,
        error: 'llmResponse is required and must be a string',
      });
    }

    const { parseTaggingResponse } = await import('../services/promptGeneration');
    const { applyParsedTaggingResponse } = await import('../services/llmTaggingService');

    const parsed = parseTaggingResponse(llmResponse);
    const results = await applyParsedTaggingResponse(parsed);

    // Enrich details with bookmark content/url for results view
    const detailsWithBookmarks = await Promise.all(
      results.details.map(async (d) => {
        const b = await prisma.bookmark.findUnique({
          where: { id: d.bookmarkId },
          select: { content: true, url: true },
        });
        const content = b?.content ?? null;
        const truncated =
          content && content.length > 150 ? content.slice(0, 150) + '...' : content;
        return {
          bookmarkId: d.bookmarkId,
          tagSlugs: d.tagSlugs,
          content: truncated,
          url: b?.url ?? null,
        };
      })
    );

    logger.info('Applied tags from LLM response', {
      processed: results.processed,
      tagged: results.tagged,
      errors: results.errors.length,
    });

    return res.json({
      success: true,
      processed: results.processed,
      tagged: results.tagged,
      errors: results.errors.length > 0 ? results.errors : undefined,
      details: detailsWithBookmarks,
    });
  } catch (error) {
    logger.error('Error applying tags from LLM response', error);
    return res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Failed to apply tags',
    });
  }
});

/**
 * POST /api/bookmarks/llm-tagging/auto
 * Automatically tag bookmarks using the configured LLM (no manual paste)
 */
router.post('/llm-tagging/auto', async (req: Request, res: Response) => {
  try {
    const limit = parseInt((req.body?.limit as string) || '20', 10) || 20;

    const { autoTagBookmarks } = await import('../services/llmTaggingService');
    const result = await autoTagBookmarks(limit);

    // Enrich details with bookmark content/url for results view
    const detailsWithBookmarks = await Promise.all(
      result.details.map(async (d) => {
        const b = await prisma.bookmark.findUnique({
          where: { id: d.bookmarkId },
          select: { content: true, url: true },
        });
        const content = b?.content ?? null;
        const truncated =
          content && content.length > 150 ? content.slice(0, 150) + '...' : content;
        return {
          bookmarkId: d.bookmarkId,
          tagSlugs: d.tagSlugs,
          content: truncated,
          url: b?.url ?? null,
        };
      })
    );

    return res.json({
      success: true,
      processed: result.processed,
      tagged: result.tagged,
      errors: result.errors,
      details: detailsWithBookmarks,
      bookmarkCount: result.bookmarkCount,
      totalUntaggedCount: result.totalUntaggedCount,
      totalBookmarkCount: result.totalBookmarkCount,
      skippedCount: result.skippedCount,
      notice: result.notice,
    });
  } catch (error) {
    logger.error('Error auto-tagging bookmarks', error);
    return res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Failed to auto-tag bookmarks',
    });
  }
});

export default router;
