// X bookmarks page
// https://x.com/i/bookmarks

(() => {
  // ------ CONFIG ------

  const SHOW_MORE_DELAY_MS = 100;
  const CURRENTLY_DISPLAYED_ITEMS_SELECTOR = 'article[role="article"]'
  const ITEMS_WRAPPER_SELECTOR = '[aria-label="Timeline: Bookmarks"] > div';
  const ITEMS_WRAPPER_OBSERVER_CONFIG = {
    attributes: false,
    childList: true,
    subtree: false,
    characterData: false,
  };

  // ------ CUSTOM FUNCTIONS & LOGIC FOR THIS PLATFORM ------

  const getItemId = (item) => {
    return item.querySelector('time')?.parentElement?.href?.split('/').pop() || null;
  };

  /** Click "show more" if present and wait for DOM to update. */
  const clickShowMoreAndWait = (item) => {
    const showMoreLinkEl = item.querySelector('button[data-testid="tweet-text-show-more-link"]');
    if (!showMoreLinkEl) return Promise.resolve();
    showMoreLinkEl.click();
    return new Promise((resolve) => setTimeout(resolve, SHOW_MORE_DELAY_MS));
  };

  /** Extract item content from tweet text or article card. */
  const getItemContent = (item) => {
    const tweetTextEl = item.querySelector('[data-testid="tweetText"]');
    if (tweetTextEl) return tweetTextEl.innerText.trim();

    const articleLabelEl = item.querySelector('[aria-label="Article"]');
    if (articleLabelEl) {
      const container = articleLabelEl.closest('[data-testid="article-cover-image"]') || articleLabelEl.parentElement.parentElement;
      return (container?.parentElement?.innerText ?? '').replace(/^\s*article\s*/i, '#').trim();
    }

    return null;
  };

  /** Original-size photo URL, or null when the image is not a Twimg media file. */
  const normalizePhotoUrl = (src) => {
    try {
      const url = new URL(src, window.location.origin);
      if (url.hostname !== 'pbs.twimg.com') return null;
      const id = url.pathname.match(/\/media\/([^./]+)/)?.[1];
      if (!id) return null;
      const format = url.searchParams.get('format');
      const extFromPath = url.pathname.match(/\.([a-z0-9]+)$/i)?.[1];
      let ext = (format || extFromPath || 'jpg').toLowerCase();
      if (ext === 'jpeg') ext = 'jpg';
      if (!['jpg', 'png', 'webp'].includes(ext)) ext = 'jpg';
      return `https://pbs.twimg.com/media/${id}.${ext}?name=orig`;
    } catch {
      return null;
    }
  };

  /**
   * Photos, GIFs, and videos attached to this post.
   * Quoted posts, link-card previews, and article covers are skipped.
   * A video player with only a blob URL is recorded without a file URL so it can be resolved later.
   */
  const getItemMedia = (item) => {
    const media = [];
    const seen = new Set();
    const consumedPhotos = new Set();

    const isOwnAttachment = (el) => {
      if (el.closest('article[role="article"]') !== item) return false;
      if (el.closest('[data-testid="card.wrapper"]')) return false;
      if (el.closest('[data-testid="article-cover-image"]')) return false;
      return true;
    };

    const push = (entry) => {
      const key = `${entry.kind}|${entry.remoteUrl || ''}|${entry.posterUrl || ''}`;
      if (seen.has(key)) return;
      seen.add(key);
      media.push(entry);
    };

    item.querySelectorAll('video').forEach((video) => {
      if (!isOwnAttachment(video)) return;
      const attrSrc = video.getAttribute('src') || video.querySelector('source')?.getAttribute('src') || '';
      const poster = video.getAttribute('poster');
      const photo = video.closest('[data-testid="tweetPhoto"]');
      if (photo) consumedPhotos.add(photo);
      const posterUrl = poster ? normalizePhotoUrl(poster) : null;
      const isGif = attrSrc.includes('/tweet_video/') || !!video.closest('[data-testid="tweetGif"]');
      if (attrSrc.startsWith('http') && attrSrc.includes('video.twimg.com')) {
        push({ kind: isGif ? 'gif' : 'video', remoteUrl: attrSrc, posterUrl });
      } else {
        push({ kind: 'video', remoteUrl: null, posterUrl });
      }
    });

    item.querySelectorAll('[data-testid="tweetPhoto"] img, img[src*="pbs.twimg.com/media"]').forEach((img) => {
      if (!isOwnAttachment(img)) return;
      const photo = img.closest('[data-testid="tweetPhoto"]');
      if (photo && consumedPhotos.has(photo)) return;
      const remoteUrl = normalizePhotoUrl(img.getAttribute('src') || '');
      if (!remoteUrl) return;
      push({ kind: 'photo', remoteUrl });
    });

    return media;
  };

  /** Build bookmark object from item DOM, or null if invalid. */
  const extractBookmarkFromItem = async (item) => {
    await clickShowMoreAndWait(item);
    const content = getItemContent(item);
    const media = getItemMedia(item);
    if (!content && media.length === 0) return null;

    const statusLinkEl = item.querySelector('a[href*="/status/"]');
    if (!statusLinkEl) return null;

    const bookmarkUrl = statusLinkEl.href.split('?')[0];
    const authorLinkEl = item.querySelector('a[href^="/"][role="link"]');
    const timeEl = item.querySelector('time');

    return {
      platform: 'x',
      url: bookmarkUrl,
      author: authorLinkEl ? '@' + authorLinkEl.getAttribute('href').slice(1) : null,
      text: content,
      timestamp: timeEl ? timeEl.getAttribute('datetime') : null,
      ...(media.length > 0 ? { media } : {}),
    };
  };

  // ------ INITIALIZE SHARED INFRASTRUCTURE ------

  if (window.__bookmarkSyncShared) {
    window.__bookmarkSyncShared.init({
      ITEMS_WRAPPER_SELECTOR,
      ITEMS_WRAPPER_OBSERVER_CONFIG,
      CURRENTLY_DISPLAYED_ITEMS_SELECTOR,
      getItemId,
      extractBookmarkFromItem,
    });
  } else {
    console.error('__bookmarkSyncShared not found');
  }
})();
