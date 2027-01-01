import { Bookmark, BookmarkMedia } from '@prisma/client';

export type SerializedBookmarkMedia = {
  id: string;
  kind: 'photo' | 'gif' | 'video';
  position: number;
  /** attached to the post itself, or inline in its article or thread */
  placement: 'attached' | 'inline';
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
    /** Why the last lookup could not find the post, or null when it was found or never checked. */
    lookupUnavailable: 'not_found' | 'private' | null;
    lookupCheckedAt: string | null;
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
    placement: media.placement === 'inline' ? 'inline' : 'attached',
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

const IMAGE_LINK = /!\[image\]\((https:\/\/[^)\s]+)\)/g;

function imageIdFromLink(url: string): string | null {
  return url.match(/^https:\/\/pbs\.twimg\.com\/media\/([^./?]+)/)?.[1] ?? null;
}

/**
 * An article or thread with the reading of each image placed right after the image's link, as a quoted block.
 * The stored text keeps only the links, so a reading saved later shows up without rewriting the text.
 */
export function longTextWithImageReadings(longText: string | null, media: BookmarkMedia[]): string | null {
  if (!longText) return longText;
  const readings = new Map<string, string>();
  for (const item of media) {
    const text = item.text?.trim();
    if (item.kind === 'photo' && text) readings.set(item.externalKey, text);
  }
  if (readings.size === 0) return longText;
  return longText.replace(IMAGE_LINK, (link: string, url: string) => {
    const id = imageIdFromLink(url);
    const reading = id ? readings.get(`photo:${id}`) : undefined;
    if (!reading) return link;
    const quoted = reading
      .split('\n')
      .map((line) => (line ? `> ${line}` : '>'))
      .join('\n');
    return `${link}\n\n> **Image reading:**\n>\n${quoted}`;
  });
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
      longText: longTextWithImageReadings(bookmark.longText, bookmark.media),
      longTextSource:
        bookmark.longTextSource === 'article' || bookmark.longTextSource === 'thread' ? bookmark.longTextSource : null,
      author: bookmark.author,
      mediaResolvedAt: bookmark.mediaResolvedAt?.toISOString() ?? null,
      lookupUnavailable:
        bookmark.lookupUnavailable === 'not_found' || bookmark.lookupUnavailable === 'private'
          ? bookmark.lookupUnavailable
          : null,
      lookupCheckedAt: bookmark.lookupCheckedAt?.toISOString() ?? null,
      unavailable: !bookmark.content && !bookmark.longText && !stored && bookmark.mediaResolvedAt != null,
      media,
    },
  };
}
