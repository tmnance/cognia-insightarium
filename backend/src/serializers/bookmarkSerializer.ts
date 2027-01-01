import { Prisma } from '@prisma/client';
import { longTextWithImageReadings, serializeBookmarkMedia, serializeBookmarkReference } from './bookmarkMediaSerializer';
import type { MatchKind } from '../services/searchService';

export const bookmarkListInclude = {
  tags: {
    include: {
      tag: true,
    },
  },
  media: {
    orderBy: { position: 'asc' as const },
  },
  referencesFrom: {
    where: { toBookmark: { deletedAt: null } },
    orderBy: { createdAt: 'asc' as const },
    include: {
      toBookmark: {
        include: { media: { orderBy: { position: 'asc' as const } } },
      },
    },
  },
} satisfies Prisma.BookmarkInclude;

export type BookmarkListRecord = Prisma.BookmarkGetPayload<{ include: typeof bookmarkListInclude }>;

export type SearchMatch = {
  score: number;
  snippet: string | null;
  matchKind: MatchKind;
};

export function serializeBookmark(bookmark: BookmarkListRecord, match?: SearchMatch) {
  const { referencesFrom, searchDirty, ...rest } = bookmark;
  void searchDirty;
  return {
    ...rest,
    longText: longTextWithImageReadings(bookmark.longText, bookmark.media),
    tags: bookmark.tags.map((bt) => ({
      ...bt.tag,
      autoTagged: bt.autoTagged,
    })),
    media: bookmark.media.map(serializeBookmarkMedia),
    references: referencesFrom
      .map((ref) => serializeBookmarkReference(ref.kind, ref.toBookmark))
      .sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'quote' ? -1 : 1)),
    ...(match
      ? { score: match.score, snippet: match.snippet, matchKind: match.matchKind }
      : {}),
  };
}
