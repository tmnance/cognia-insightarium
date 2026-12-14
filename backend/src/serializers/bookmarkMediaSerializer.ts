import { BookmarkMedia } from '@prisma/client';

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
};

function mediaKind(kind: string): SerializedBookmarkMedia['kind'] {
  if (kind === 'gif' || kind === 'video') return kind;
  return 'photo';
}

function mediaStatus(status: string): SerializedBookmarkMedia['status'] {
  if (status === 'stored' || status === 'failed') return status;
  return 'pending';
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
  };
}
