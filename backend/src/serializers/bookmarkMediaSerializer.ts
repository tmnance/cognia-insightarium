import { Bookmark, BookmarkMedia } from '@prisma/client';

export type SerializedBookmarkMedia = {
  id: string;
  kind: 'photo' | 'gif' | 'video';
  position: number;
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
};

export type SerializedReference = {
  kind: 'quote' | 'link';
  bookmark: {
    id: string;
    source: string;
    externalId: string | null;
    url: string | null;
    content: string | null;
    longText: string | null;
    longTextSource: 'article' | 'thread' | null;
    author: string | null;
    mediaResolvedAt: string | null;
    unavailable: boolean;
    media: SerializedBookmarkMedia[];
  };
};

function mediaKind(kind: string): SerializedBookmarkMedia['kind'] {
  if (kind === 'gif' || kind === 'video') return kind;
  return 'photo';
}

function mediaStatus(status: string): SerializedBookmarkMedia['status'] {
  if (status === 'stored' || status === 'failed') return status;
  return 'pending';
}

function textSource(source: string | null): SerializedBookmarkMedia['textSource'] {
  if (source === 'vision' || source === 'subtitles' || source === 'speech') return source;
  return null;
}

export function serializeBookmarkMedia(media: BookmarkMedia): SerializedBookmarkMedia {
  const status = mediaStatus(media.status);
  return {
    id: media.id,
    kind: mediaKind(media.kind),
    position: media.position,
    status,
    mimeType: media.mimeType,
    byteSize: media.byteSize,
    width: media.width,
    height: media.height,
    durationMs: media.durationMs,
    error: media.error,
    url: status === 'stored' ? `/api/bookmarks/${media.bookmarkId}/media/${media.id}/file` : null,
    text: media.text,
    textSource: textSource(media.textSource),
  };
}

export function serializeBookmarkReference(
  kind: string,
  bookmark: Bookmark & { media: BookmarkMedia[] }
): SerializedReference {
  const media = [...bookmark.media].sort((a, b) => a.position - b.position).map(serializeBookmarkMedia);
  const stored = media.some((item) => item.status === 'stored');
  return {
    kind: kind === 'quote' ? 'quote' : 'link',
    bookmark: {
      id: bookmark.id,
      source: bookmark.source,
      externalId: bookmark.externalId,
      url: bookmark.url,
      content: bookmark.content,
      longText: bookmark.longText,
      longTextSource:
        bookmark.longTextSource === 'article' || bookmark.longTextSource === 'thread' ? bookmark.longTextSource : null,
      author: bookmark.author,
      mediaResolvedAt: bookmark.mediaResolvedAt?.toISOString() ?? null,
      unavailable: !bookmark.content && !bookmark.longText && !stored && bookmark.mediaResolvedAt != null,
      media,
    },
  };
}
