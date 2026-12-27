// X bookmarks page
// https://x.com/i/bookmarks

(() => {
  // ------ CONFIG ------

  const SHOW_MORE_TIMEOUT_MS = 1500;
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

  /** Click "show more" if present and wait until the extra text is in the caption. */
  const clickShowMoreAndWait = (item) => {
    const showMoreLinkEl = item.querySelector('button[data-testid="tweet-text-show-more-link"]');
    if (!showMoreLinkEl) return Promise.resolve();
    showMoreLinkEl.click();
    return new Promise((resolve) => {
      const started = Date.now();
      const tick = () => {
        const stillThere = item.querySelector('button[data-testid="tweet-text-show-more-link"]');
        if (!stillThere || Date.now() - started > SHOW_MORE_TIMEOUT_MS) {
          resolve();
          return;
        }
        setTimeout(tick, 50);
      };
      setTimeout(tick, 50);
    });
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
      if (!item.contains(el)) return false;
      const ownerArticle = el.closest('article');
      if (ownerArticle && ownerArticle !== item) return false;
      const quoteFrame = el.closest('[data-testid="quoteTweet"], [data-slot="embedded-tweet-frame"]');
      if (quoteFrame && item.contains(quoteFrame) && !quoteFrame.contains(item)) return false;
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

  const parseStatusHref = (href) => {
    try {
      const url = new URL(href, window.location.origin);
      const match = url.pathname.match(/^\/([A-Za-z0-9_]+)\/status\/(\d+)\/?$/);
      if (!match) return null;
      return { id: match[2], url: `${url.origin}${url.pathname}` };
    } catch {
      return null;
    }
  };

  /**
   * Quoted posts (nested articles) and status links in this post's own text.
   * The timestamp link of this post is not a reference.
   */
  const getItemReferences = (item, ownId) => {
    const refs = [];
    const seen = new Set();
    const push = (kind, href) => {
      const parsed = parseStatusHref(href);
      if (!parsed || parsed.id === ownId || seen.has(parsed.id)) return;
      seen.add(parsed.id);
      refs.push({ kind, url: parsed.url });
    };

    // The first timestamp is this post. A later timestamp is a quote, including
    // quote cards that are not a nested article.
    item.querySelectorAll('time').forEach((time, index) => {
      if (index === 0) return;
      const owner = time.closest('article[role="article"]');
      if (owner && owner !== item) {
        const parent = owner.parentElement?.closest('article[role="article"]');
        if (parent !== item) return;
      }
      const href = time.parentElement?.href;
      if (href) push('quote', href);
    });

    item.querySelectorAll('a[href*="/status/"]').forEach((anchor) => {
      if (anchor.closest('article[role="article"]') !== item) return;
      if (anchor.querySelector('time')) return;
      push('link', anchor.href);
    });

    return refs.slice(0, 8);
  };

  /** Drop captured status URLs from the caption once they are stored as references. */
  const stripReferenceUrls = (text, refs) => {
    if (!text || refs.length === 0) return text;
    let next = text;
    for (const ref of refs) {
      const id = ref.url.match(/status\/(\d+)/)?.[1];
      if (!id) continue;
      next = next.replace(new RegExp(`https?:\\/\\/\\S*${id}\\S*`, 'g'), '');
      next = next.replace(new RegExp(`(?:x|twitter)\\.com\\/\\S*${id}\\S*`, 'g'), '');
    }
    const cleaned = next.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').replace(/[ \t]{2,}/g, ' ').trim();
    return cleaned || null;
  };

  /** Build bookmark object from item DOM, or null if invalid. */
  const extractBookmarkFromItem = async (item) => {
    await clickShowMoreAndWait(item);
    const media = getItemMedia(item);
    const timeEl = item.querySelector('time');
    const timeHref = timeEl?.parentElement?.href;
    const fallbackLink = timeHref ? null : item.querySelector('a[href*="/status/"]');
    const bookmarkUrl = (timeHref || fallbackLink?.href || '').split('?')[0];
    if (!bookmarkUrl) return null;

    const ownId = bookmarkUrl.split('/').filter(Boolean).pop();
    const references = getItemReferences(item, ownId);
    const content = stripReferenceUrls(getItemContent(item), references);
    if (!content && media.length === 0 && references.length === 0) return null;

    const authorLinkEl = item.querySelector('a[href^="/"][role="link"]');

    return {
      platform: 'x',
      url: bookmarkUrl,
      author: authorLinkEl ? '@' + authorLinkEl.getAttribute('href').slice(1) : null,
      text: content,
      timestamp: timeEl ? timeEl.getAttribute('datetime') : null,
      ...(media.length > 0 ? { media } : {}),
      ...(references.length > 0 ? { references } : {}),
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
