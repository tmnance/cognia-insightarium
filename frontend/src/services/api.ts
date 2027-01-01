import axios from 'axios';

const api = axios.create({
  baseURL: '/api',
  headers: {
    'Content-Type': 'application/json',
  },
});

export interface Tag {
  id: string;
  name: string;
  slug: string;
  description?: string | null;
  color?: string | null;
  autoTagged?: boolean;
  bookmarkCount?: number;
}

export interface BookmarkMedia {
  id: string;
  kind: 'photo' | 'gif' | 'video';
  position: number;
  /** attached to the post itself, or inline in its article or thread */
  placement?: 'attached' | 'inline';
  status: 'pending' | 'stored' | 'failed';
  mimeType: string | null;
  byteSize: number | null;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  error: string | null;
  url: string | null;
  text: string | null;
  textSource: 'vision' | 'subtitles' | 'speech' | null;
}

export interface BookmarkReference {
  kind: 'quote' | 'link';
  bookmark: {
    id: string;
    source: string;
    externalId?: string | null;
    url?: string | null;
    content?: string | null;
    longText?: string | null;
    longTextSource?: 'article' | 'thread' | null;
    author?: string | null;
    mediaResolvedAt?: string | null;
    lookupUnavailable?: 'not_found' | 'private' | null;
    lookupCheckedAt?: string | null;
    unavailable: boolean;
    media: BookmarkMedia[];
  };
}

export interface Bookmark {
  id: string;
  source: string;
  externalId?: string | null;
  url?: string | null;
  content?: string | null;
  /** Full article, or the whole thread, as Markdown when the saved post is only its opening. */
  longText?: string | null;
  longTextSource?: 'article' | 'thread' | null;
  longTextResolvedAt?: string | null;
  /** Why the last X post lookup could not find the post, or null when it was found or never checked. */
  lookupUnavailable?: 'not_found' | 'private' | null;
  lookupCheckedAt?: string | null;
  author?: string | null;
  createdAt: string;
  updatedAt: string;
  sourceCreatedAt?: string | null;
  firstIngestedAt?: string | null;
  lastIngestedAt?: string | null;
  mediaResolvedAt?: string | null;
  referencesResolvedAt?: string | null;
  tags?: Tag[];
  media?: BookmarkMedia[];
  references?: BookmarkReference[];
  score?: number;
  snippet?: string | null;
  matchKind?: 'caption' | 'author' | 'tags' | 'longText' | 'media' | 'quote' | 'link' | 'url';
}

export interface ApiResponse<T> {
  success: boolean;
  count?: number;
  bookmarks?: T[];
  bookmark?: T;
  error?: string;
}

export interface SavedBookmarkUrl {
  label: string;
  url: string;
}

export interface TaggingResultDetail {
  bookmarkId: string;
  tagSlugs: string[];
  content?: string | null;
  url?: string | null;
}

export const configApi = {
  getConfig: async (): Promise<{ savedBookmarkUrls: SavedBookmarkUrl[] }> => {
    const response = await api.get<{ success: boolean; savedBookmarkUrls: SavedBookmarkUrl[] }>('/config');
    if (!response.data.success) throw new Error('Failed to load config');
    return { savedBookmarkUrls: response.data.savedBookmarkUrls };
  },
};

export const bookmarkApi = {
  // Get all bookmarks
  getAll: async (
    source?: string,
    tags?: string[],
    options?: { q?: string; untagged?: boolean }
  ): Promise<Bookmark[]> => {
    const params: Record<string, string> = {};
    if (source) params.source = source;
    if (tags && tags.length > 0) params.tags = tags.join(',');
    if (options?.q) params.q = options.q;
    if (options?.untagged) params.untagged = 'true';
    const response = await api.get<ApiResponse<Bookmark>>('/bookmarks', { params });
    return response.data.bookmarks || [];
  },

  // Add URL bookmark
  addUrl: async (url: string): Promise<Bookmark> => {
    const response = await api.post<ApiResponse<Bookmark>>('/bookmarks/url', { url });
    if (!response.data.bookmark) {
      throw new Error(response.data.error || 'Failed to add URL');
    }
    return response.data.bookmark;
  },

  // Add raw text content
  addRawText: async (content: string): Promise<Bookmark> => {
    const response = await api.post<ApiResponse<Bookmark>>('/content/raw', {
      content,
    });
    if (!response.data.bookmark) {
      throw new Error(response.data.error || 'Failed to add raw text');
    }
    return response.data.bookmark;
  },

  fetchBookmarkMedia: async (
    bookmarkId: string
  ): Promise<{
    media: BookmarkMedia[];
    downloaded: number;
    failed: number;
    unavailable: 'not_found' | 'private' | null;
    references: BookmarkReference[];
    content: string | null;
  }> => {
    const response = await api.post<{
      success: boolean;
      media?: BookmarkMedia[];
      downloaded?: number;
      failed?: number;
      unavailable?: 'not_found' | 'private' | null;
      references?: BookmarkReference[];
      content?: string | null;
      error?: string;
    }>(`/bookmarks/${bookmarkId}/media/fetch`);
    if (!response.data.success || !response.data.media) {
      throw new Error(response.data.error || 'Failed to fetch media');
    }
    return {
      media: response.data.media,
      downloaded: response.data.downloaded ?? 0,
      failed: response.data.failed ?? 0,
      unavailable: response.data.unavailable ?? null,
      references: response.data.references ?? [],
      content: response.data.content ?? null,
    };
  },

  readBookmarkImages: async (
    bookmarkId: string
  ): Promise<{ media: BookmarkMedia[]; read: number; failed: number }> => {
    const response = await api.post<{
      success: boolean;
      media?: BookmarkMedia[];
      read?: number;
      failed?: number;
      error?: string;
    }>(`/bookmarks/${bookmarkId}/media/read`);
    if (!response.data.success || !response.data.media) {
      throw new Error(response.data.error || 'Failed to read images');
    }
    return {
      media: response.data.media,
      read: response.data.read ?? 0,
      failed: response.data.failed ?? 0,
    };
  },

  fetchMissingMedia: async (): Promise<{
    examined: number;
    downloaded: number;
    failed: number;
    errors: Array<{ bookmarkId: string; error: string }>;
  }> => {
    const response = await api.post<{
      success: boolean;
      examined: number;
      downloaded: number;
      failed: number;
      errors: Array<{ bookmarkId: string; error: string }>;
      error?: string;
    }>('/bookmarks/media/fetch');
    if (!response.data.success) {
      throw new Error(response.data.error || 'Failed to fetch media');
    }
    return {
      examined: response.data.examined,
      downloaded: response.data.downloaded,
      failed: response.data.failed,
      errors: response.data.errors ?? [],
    };
  },

  // Delete bookmark (soft delete)
  delete: async (bookmarkId: string): Promise<void> => {
    const response = await api.delete<ApiResponse<Bookmark>>(`/bookmarks/${bookmarkId}`);
    if (!response.data.success) {
      throw new Error(response.data.error || 'Failed to delete bookmark');
    }
  },

  // Bulk save bookmarks
  bulkSave: async (items: Array<{ platform: string; url?: string; text?: string; author?: string; timestamp?: string; media?: Array<{ kind: 'photo' | 'gif' | 'video'; remoteUrl?: string | null; posterUrl?: string | null }> }>): Promise<{ saved: number; failed: number; bookmarks: Bookmark[] }> => {
    const response = await api.post<{ success: boolean; saved: number; failed: number; bookmarks: Bookmark[]; errors?: Array<{ item: unknown; error: string }> }>('/bookmarks/bulk', items);
    if (!response.data.success) {
      throw new Error('Failed to save bookmarks');
    }
    return {
      saved: response.data.saved,
      failed: response.data.failed,
      bookmarks: response.data.bookmarks,
    };
  },

  // Check for duplicates and changes (batched to avoid 413 Payload Too Large)
  checkDuplicates: async (items: Array<{ platform: string; url?: string; text?: string; author?: string; timestamp?: string }>): Promise<{
    duplicateIndices: number[];
    changedIndices: number[];
    mediaIndices: number[];
    referenceIndices: number[];
    changeDetails: Record<number, { fields: string[]; existingContent?: string | null; existingAuthor?: string | null; newContent?: string | null; newAuthor?: string | null }>;
  }> => {
    const BATCH_SIZE = 100;
    const duplicateIndices: number[] = [];
    const changedIndices: number[] = [];
    const mediaIndices: number[] = [];
    const referenceIndices: number[] = [];
    const changeDetails: Record<number, { fields: string[] }> = {};

    for (let offset = 0; offset < items.length; offset += BATCH_SIZE) {
      const batch = items.slice(offset, offset + BATCH_SIZE);
      const response = await api.post<{
        success: boolean;
        duplicateIndices: number[];
        changedIndices: number[];
        mediaIndices?: number[];
        referenceIndices?: number[];
        changeDetails: Record<number, { fields: string[]; existingContent?: string | null; existingAuthor?: string | null; newContent?: string | null; newAuthor?: string | null }>;
        duplicateCount: number;
        changedCount: number;
      }>('/bookmarks/check-duplicates', batch);
      if (!response.data.success) {
        throw new Error('Failed to check for duplicates');
      }
      duplicateIndices.push(...response.data.duplicateIndices.map((i) => i + offset));
      changedIndices.push(...response.data.changedIndices.map((i) => i + offset));
      mediaIndices.push(...(response.data.mediaIndices ?? []).map((i) => i + offset));
      referenceIndices.push(...(response.data.referenceIndices ?? []).map((i) => i + offset));
      if (response.data.changeDetails) {
        Object.entries(response.data.changeDetails).forEach(([key, value]) => {
          changeDetails[parseInt(key) + offset] = value;
        });
      }
    }

    return { duplicateIndices, changedIndices, mediaIndices, referenceIndices, changeDetails };
  },

  // Tag-related methods
  tags: {
    // Get all tags
    getAll: async (): Promise<Tag[]> => {
      const response = await api.get<{ success: boolean; count: number; tags: Tag[] }>('/tags');
      return response.data.tags || [];
    },
    // Get tag by slug
    getBySlug: async (slug: string): Promise<Tag> => {
      const response = await api.get<{ success: boolean; tag: Tag }>(`/tags/${slug}`);
      return response.data.tag;
    },
    // Create a new tag
    create: async (data: {
      name: string;
      slug: string;
      description?: string | null;
      color?: string | null;
    }): Promise<Tag> => {
      const response = await api.post<{ success: boolean; tag: Tag; error?: string }>('/tags', data);
      if (!response.data.tag) {
        throw new Error(response.data.error || 'Failed to create tag');
      }
      return response.data.tag;
    },
    // Update a tag by ID
    update: async (
      id: string,
      data: {
        name?: string;
        slug?: string;
        description?: string | null;
        color?: string | null;
      }
    ): Promise<Tag> => {
      const response = await api.put<{ success: boolean; tag: Tag; error?: string }>(`/tags/${id}`, data);
      if (!response.data.tag) {
        throw new Error(response.data.error || 'Failed to update tag');
      }
      return response.data.tag;
    },
    // Delete a tag by ID
    delete: async (id: string): Promise<{ bookmarkCount: number }> => {
      const response = await api.delete<{ success: boolean; bookmarkCount: number; error?: string }>(`/tags/${id}`);
      if (!response.data.success) {
        throw new Error(response.data.error || 'Failed to delete tag');
      }
      return { bookmarkCount: response.data.bookmarkCount };
    },
    // Copy tag assignment: add From tag to every bookmark that has the To tag
    copyAssignment: async (
      fromTagId: string,
      toTagId: string
    ): Promise<{ bookmarksUpdated: number; bookmarksWithDestination: number }> => {
      const response = await api.post<{
        success: boolean;
        bookmarksUpdated: number;
        bookmarksWithDestination: number;
        error?: string;
      }>(`/tags/${fromTagId}/copy-assignment`, { toTagId });
      if (!response.data.success) {
        throw new Error(response.data.error || 'Failed to copy tag assignment');
      }
      return {
        bookmarksUpdated: response.data.bookmarksUpdated,
        bookmarksWithDestination: response.data.bookmarksWithDestination,
      };
    },
  },

  // Bookmark tag management
  bookmarkTags: {
    // Get tags for a bookmark
    getByBookmarkId: async (bookmarkId: string): Promise<Tag[]> => {
      const response = await api.get<{ success: boolean; count: number; tags: Tag[] }>(`/bookmarks/${bookmarkId}/tags`);
      return response.data.tags || [];
    },
    // Add tag to bookmark
    add: async (bookmarkId: string, tagId: string): Promise<void> => {
      await api.post(`/bookmarks/${bookmarkId}/tags`, { tagId });
    },
    // Add tag to bookmark by slug
    addBySlug: async (bookmarkId: string, tagSlug: string): Promise<void> => {
      await api.post(`/bookmarks/${bookmarkId}/tags`, { tagSlug });
    },
    // Remove tag from bookmark
    remove: async (bookmarkId: string, tagId: string): Promise<void> => {
      await api.delete(`/bookmarks/${bookmarkId}/tags/${tagId}`);
    },
  },

  // LLM-based tagging
  tagging: {
    // Get tagging statistics
    getStats: async (): Promise<{ totalUntaggedCount: number; totalBookmarkCount: number; llmBookmarkCategorizationUrl: string; llmEnabled: boolean }> => {
      const response = await api.get<{ success: boolean; totalUntaggedCount: number; totalBookmarkCount: number; llmBookmarkCategorizationUrl: string; llmEnabled: boolean }>('/bookmarks/llm-tagging/stats');
      return {
        totalUntaggedCount: response.data.totalUntaggedCount,
        totalBookmarkCount: response.data.totalBookmarkCount,
        llmBookmarkCategorizationUrl: response.data.llmBookmarkCategorizationUrl,
        llmEnabled: response.data.llmEnabled ?? false,
      };
    },
    // Generate prompt for LLM tagging
    generatePrompt: async (limit?: number): Promise<{ prompt: string; bookmarkIds: string[]; bookmarkCount: number; remainingCount: number; totalUntaggedCount: number; totalBookmarkCount: number; skippedCount: number; notice?: string }> => {
      const params = limit ? { limit: limit.toString() } : {};
      const response = await api.get<{ success: boolean; prompt: string; bookmarkIds: string[]; bookmarkCount: number; remainingCount: number; totalUntaggedCount: number; totalBookmarkCount: number; skippedCount?: number; notice?: string }>('/bookmarks/llm-tagging/prompt', { params });
      return {
        prompt: response.data.prompt,
        bookmarkIds: response.data.bookmarkIds,
        bookmarkCount: response.data.bookmarkCount,
        remainingCount: response.data.remainingCount,
        totalUntaggedCount: response.data.totalUntaggedCount,
        totalBookmarkCount: response.data.totalBookmarkCount,
        skippedCount: response.data.skippedCount ?? 0,
        notice: response.data.notice,
      };
    },
    // Apply tags from LLM response
    applyResponse: async (
      llmResponse: string
    ): Promise<{
      processed: number;
      tagged: number;
      errors?: Array<{ bookmarkId: string; error: string }>;
      details: TaggingResultDetail[];
    }> => {
      const response = await api.post<{
        success: boolean;
        processed: number;
        tagged: number;
        errors?: Array<{ bookmarkId: string; error: string }>;
        details: TaggingResultDetail[];
      }>('/bookmarks/llm-tagging/apply', { llmResponse });
      return {
        processed: response.data.processed,
        tagged: response.data.tagged,
        errors: response.data.errors,
        details: response.data.details ?? [],
      };
    },
    // Auto-tag bookmarks using configured LLM (no manual paste)
    autoTag: async (
      limit?: number
    ): Promise<{
      processed: number;
      tagged: number;
      bookmarkCount: number;
      totalUntaggedCount: number;
      totalBookmarkCount: number;
      skippedCount: number;
      notice?: string;
      errors?: Array<{ bookmarkId: string; error: string }>;
      details: TaggingResultDetail[];
    }> => {
      const response = await api.post<{
        success: boolean;
        processed: number;
        tagged: number;
        bookmarkCount: number;
        totalUntaggedCount: number;
        totalBookmarkCount: number;
        skippedCount?: number;
        notice?: string;
        errors?: Array<{ bookmarkId: string; error: string }>;
        details: TaggingResultDetail[];
      }>('/bookmarks/llm-tagging/auto', { limit: limit ?? 20 });
      return {
        processed: response.data.processed,
        tagged: response.data.tagged,
        bookmarkCount: response.data.bookmarkCount,
        totalUntaggedCount: response.data.totalUntaggedCount,
        totalBookmarkCount: response.data.totalBookmarkCount,
        skippedCount: response.data.skippedCount ?? 0,
        notice: response.data.notice,
        errors: response.data.errors,
        details: response.data.details ?? [],
      };
    },
  },
};

