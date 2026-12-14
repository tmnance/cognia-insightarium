import { useEffect, useState, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { bookmarkApi } from '../services/api';

interface BookmarkItemProps {
  bookmark: SaveBookmark;
  index: number;
  isDuplicate: boolean;
  isChanged: boolean;
  needsMedia: boolean;
  needsReferences: boolean;
  changeDetail?: { fields: string[]; existingContent?: string | null; existingAuthor?: string | null; newContent?: string | null; newAuthor?: string | null };
  isExpanded: boolean;
  onToggleExpand: () => void;
}

function BookmarkItem({ bookmark, isDuplicate, isChanged, needsMedia, needsReferences, changeDetail, isExpanded, onToggleExpand }: BookmarkItemProps) {
  const contentRef = useRef<HTMLDivElement>(null);
  const [showExpandButton, setShowExpandButton] = useState(false);
  const hasContentChanges = isChanged && changeDetail?.fields.includes('content');
  const hasAuthorChanges = isChanged && changeDetail?.fields.includes('author');

  // Check if content should show expand button
  useEffect(() => {
    if (contentRef.current && !isExpanded && bookmark.text) {
      const isTruncated = contentRef.current.scrollHeight > contentRef.current.clientHeight;
      setShowExpandButton(isTruncated);
    } else if (isExpanded) {
      setShowExpandButton(true);
    }
  }, [isExpanded, bookmark.text]);

  return (
    <div
      className={`border rounded-lg p-4 transition-colors ${
        isDuplicate
          ? 'border-amber-300 bg-amber-50 hover:bg-amber-100'
          : isChanged
          ? 'border-blue-300 bg-blue-50 hover:bg-blue-100'
          : 'border-gray-200 hover:bg-gray-50'
      }`}
    >
      <div className="flex items-start justify-between">
        <div className="flex-1">
          <div className="flex items-center gap-2 mb-2 flex-wrap">
            <span className="px-2 py-1 bg-blue-100 text-blue-800 text-xs font-semibold rounded-sm">
              {bookmark.platform.toUpperCase()}
            </span>
            {isDuplicate && (
              <span className="px-2 py-1 bg-amber-200 text-amber-800 text-xs font-semibold rounded-sm flex items-center gap-1">
                <svg
                  className="w-3 h-3"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"
                  />
                </svg>
                Duplicate
              </span>
            )}
            {isChanged && (
              <span className="px-2 py-1 bg-blue-200 text-blue-800 text-xs font-semibold rounded-sm flex items-center gap-1" title={changeDetail?.fields ? `Changed: ${changeDetail.fields.join(', ')}` : 'Updated'}>
                <svg
                  className="w-3 h-3"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"
                  />
                </svg>
                Updated
              </span>
            )}
            {bookmark.author && (
              <span className="text-sm text-gray-600">
                {hasAuthorChanges && changeDetail?.existingAuthor ? (
                  <>
                    <span className="bg-red-100 text-red-800 line-through px-1 rounded-sm text-xs">
                      @{normalizeAuthor(changeDetail.existingAuthor)}
                    </span>
                    {' → '}
                    <span className="bg-green-100 text-green-800 px-1 rounded-sm text-xs">
                      @{normalizeAuthor(bookmark.author)}
                    </span>
                  </>
                ) : (
                  <>@{normalizeAuthor(bookmark.author)}</>
                )}
              </span>
            )}
            {bookmark.timestamp && (
              <span className="text-xs text-gray-400">
                {new Date(bookmark.timestamp).toLocaleDateString()}
              </span>
            )}
            {mediaLabel(bookmark.media) && (
              <span className="px-2 py-1 bg-emerald-100 text-emerald-800 text-xs font-semibold rounded-sm">
                {mediaLabel(bookmark.media)}
              </span>
            )}
            {isDuplicate && needsMedia && (
              <span className="px-2 py-1 bg-emerald-100 text-emerald-800 text-xs font-semibold rounded-sm">
                Media to save
              </span>
            )}
            {needsReferences && (
              <span className="px-2 py-1 bg-slate-100 text-slate-700 text-xs font-semibold rounded-sm">
                {bookmark.references?.length} linked post{(bookmark.references?.length ?? 0) === 1 ? '' : 's'}
              </span>
            )}
          </div>

          {bookmark.url && (
            <a
              href={bookmark.url}
              target="_blank"
              rel="noopener noreferrer"
              className="text-blue-600 hover:text-blue-800 text-sm break-all block mb-2"
            >
              {bookmark.url}
            </a>
          )}

          {bookmark.text && (
            <div className="mt-2">
              {hasContentChanges ? (
                <div className="space-y-2">
                  {isExpanded && changeDetail?.existingContent && (
                    <div className="p-2 bg-red-50 border border-red-200 rounded-sm">
                      <p className="text-xs text-red-700 font-medium mb-1">Previous:</p>
                      <p className="text-sm text-red-800 line-through whitespace-pre-wrap">
                        {changeDetail.existingContent}
                      </p>
                    </div>
                  )}
                  <div
                    ref={contentRef}
                    className={`text-sm whitespace-pre-wrap ${
                      isExpanded ? '' : 'line-clamp-3'
                    }`}
                  >
                    {isExpanded && changeDetail?.existingContent ? (
                      <>
                        <p className="text-xs text-green-700 font-medium mb-1">Updated:</p>
                        <p className="text-gray-700 bg-green-50 border border-green-200 px-2 py-1 rounded-sm">
                          {bookmark.text}
                        </p>
                      </>
                    ) : (
                      <span className="bg-green-50 border border-green-200 px-1 rounded-sm">
                        {bookmark.text}
                      </span>
                    )}
                  </div>
                </div>
              ) : (
                <p
                  ref={contentRef}
                  className={`text-gray-700 text-sm whitespace-pre-wrap ${
                    isExpanded ? '' : 'line-clamp-3'
                  }`}
                >
                  {bookmark.text}
                </p>
              )}
              {showExpandButton && (
                <button
                  onClick={onToggleExpand}
                  className="mt-2 text-blue-600 hover:text-blue-800 text-sm font-medium transition-colors"
                >
                  {isExpanded ? 'Show less' : 'Show more'}
                </button>
              )}
            </div>
          )}

          {isChanged && changeDetail?.fields && changeDetail.fields.length > 0 && (
            <div className="mt-3 pt-3 border-t border-blue-200">
              <p className="text-xs text-blue-700 font-medium mb-2">Changes detected:</p>
              <ul className="text-xs text-blue-600 list-disc list-inside space-y-1">
                {changeDetail.fields.map((field) => (
                  <li key={field}>
                    {field === 'content' && 'Content has been updated'}
                    {field === 'author' && 'Author has been updated'}
                    {field === 'library' && 'This post was only linked from another bookmark'}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

interface SaveMedia {
  kind: 'photo' | 'gif' | 'video';
  remoteUrl?: string | null;
  posterUrl?: string | null;
}

interface SaveReference {
  kind: 'quote' | 'link';
  url: string;
}

interface SaveBookmark {
  platform: string;
  url: string;
  author?: string;
  text?: string;
  timestamp?: string;
  media?: SaveMedia[];
  references?: SaveReference[];
}

function mediaLabel(media: SaveMedia[] | undefined): string | null {
  if (!media || media.length === 0) return null;
  const counts = { photo: 0, gif: 0, video: 0 };
  for (const item of media) counts[item.kind] += 1;
  const parts: string[] = [];
  if (counts.photo > 0) parts.push(`${counts.photo} photo${counts.photo === 1 ? '' : 's'}`);
  if (counts.gif > 0) parts.push(`${counts.gif} GIF${counts.gif === 1 ? '' : 's'}`);
  if (counts.video > 0) parts.push(`${counts.video} video${counts.video === 1 ? '' : 's'}`);
  return parts.join(', ');
}

interface PostMessageData {
  bookmarksToSave: SaveBookmark[];
}

/** Remove leading '@' from author string if present */
const normalizeAuthor = (author: string | undefined): string | undefined => {
  if (!author) return undefined;
  const normalized = author.replace(/^@+/, '').trim();
  return normalized || undefined;
};

export default function Save() {
  const navigate = useNavigate();
  const [bookmarks, setBookmarks] = useState<SaveBookmark[]>([]);
  const [duplicateIndices, setDuplicateIndices] = useState<Set<number>>(new Set());
  const [changedIndices, setChangedIndices] = useState<Set<number>>(new Set());
  const [mediaIndices, setMediaIndices] = useState<Set<number>>(new Set());
  const [referenceIndices, setReferenceIndices] = useState<Set<number>>(new Set());
  const [changeDetails, setChangeDetails] = useState<Record<number, { fields: string[]; existingContent?: string | null; existingAuthor?: string | null; newContent?: string | null; newAuthor?: string | null }>>({});
  const [expandedBookmarks, setExpandedBookmarks] = useState<Set<number>>(new Set());
  const [isCheckingDuplicates, setIsCheckingDuplicates] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [isReady, setIsReady] = useState(false);
  const messageHandlerRef = useRef<((event: MessageEvent) => void) | null>(null);

  const checkForDuplicates = async (bookmarksToCheck: SaveBookmark[]) => {
    if (bookmarksToCheck.length === 0) return;

    try {
      setIsCheckingDuplicates(true);
      const result = await bookmarkApi.checkDuplicates(bookmarksToCheck);
      setDuplicateIndices(new Set(result.duplicateIndices));
      setChangedIndices(new Set(result.changedIndices));
      setMediaIndices(new Set(result.mediaIndices));
      setReferenceIndices(new Set(result.referenceIndices));
      setChangeDetails(result.changeDetails || {});

      if (result.duplicateIndices.length > 0 || result.changedIndices.length > 0) {
        console.log(`Found ${result.duplicateIndices.length} duplicate(s) and ${result.changedIndices.length} changed bookmark(s)`, result);
      }
    } catch (err) {
      console.error('Error checking for duplicates:', err);
      // Don't show error to user, just log it - duplicate checking is not critical
    } finally {
      setIsCheckingDuplicates(false);
    }
  };

  useEffect(() => {
    // Set up postMessage listener
    const handleMessage = (event: MessageEvent<PostMessageData>) => {
      // Validate message structure
      if (!event.data || typeof event.data !== 'object') {
        return;
      }

      const data = event.data as PostMessageData;
      console.log('Received message:', data);

      try {
        // Parse the payload
        if (!data.bookmarksToSave || data.bookmarksToSave.length === 0) {
          setError('Received message but no bookmarksToSave found');
          return;
        }

        // Validate bookmarks have required fields
        const validBookmarks = data.bookmarksToSave.filter((bookmark: SaveBookmark) => bookmark && (bookmark.url || bookmark.text || (bookmark.media && bookmark.media.length > 0)));

        if (validBookmarks.length === 0) {
          setError('No valid bookmarks found. Bookmarks must have at least a "url" or "text" field.');
          return;
        }

        setBookmarks(validBookmarks);
        setError(null);
        setDuplicateIndices(new Set()); // Reset duplicate indices
        setChangedIndices(new Set()); // Reset changed indices
        setChangeDetails({}); // Reset change details

        console.log('Received bookmarks:', validBookmarks);

        // Check for duplicates after receiving bookmarks
        checkForDuplicates(validBookmarks);
      } catch (err) {
        const errorMessage = err instanceof Error ? err.message : 'Failed to parse data';
        setError(`Error parsing save data: ${errorMessage}. Make sure the payload contains valid JSON.`);
        console.error('Error parsing save data:', err);
        console.error('Message data:', event.data);
      }
    };

    // Store handler reference for cleanup
    messageHandlerRef.current = handleMessage;

    // Add event listener
    window.addEventListener('message', handleMessage);
    setIsReady(true);

    // Cleanup
    return () => {
      if (messageHandlerRef.current) {
        window.removeEventListener('message', messageHandlerRef.current);
      }
    };
  }, []);

  const handleSaveAll = async () => {
    // Save new and changed bookmarks. A duplicate is saved again only when it has media
    // or a linked post that is not already stored.
    const bookmarksToSave = bookmarks
      .filter(
        (_bookmark, index) =>
          !duplicateIndices.has(index) || mediaIndices.has(index) || referenceIndices.has(index)
      )
      .map((bookmark) => ({
        ...bookmark,
        author: normalizeAuthor(bookmark.author),
      }));

    if (bookmarksToSave.length === 0) return;

    setIsSaving(true);
    setError(null);
    setSuccessMessage(null);

    try {
      const result = await bookmarkApi.bulkSave(bookmarksToSave);

      const newCount = bookmarks.length - duplicateIndices.size - changedIndices.size;
      const updatedCount = changedIndices.size;

      if (result.saved > 0) {
        setSuccessMessage(
          `Successfully saved ${newCount} new bookmark${newCount > 1 ? 's' : ''}` +
          `${updatedCount > 0 ? ` and updated ${updatedCount} existing bookmark${updatedCount > 1 ? 's' : ''}` : ''}` +
          `${result.failed > 0 ? ` (${result.failed} failed)` : ''}`
        );

        // Redirect to dashboard after a short delay
        setTimeout(() => {
          navigate('/');
        }, 2000);
      } else {
        setError(`Failed to save all bookmarks. ${result.failed} bookmark(s) failed.`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save bookmarks');
    } finally {
      setIsSaving(false);
    }
  };

  const newBookmarksCount = bookmarks.length - duplicateIndices.size - changedIndices.size;
  const changedBookmarksCount = changedIndices.size;
  const duplicateBookmarksCount = duplicateIndices.size;
  const mediaOnlyCount = mediaIndices.size;
  const referenceOnlyCount = [...referenceIndices].filter((index) => !mediaIndices.has(index)).length;
  const bookmarksToSaveCount = newBookmarksCount + changedBookmarksCount + mediaOnlyCount + referenceOnlyCount;
  const saveLabel = () => {
    if (isSaving) return 'Saving...';
    if (bookmarksToSaveCount === 0) return 'No Bookmarks to Save';
    const parts: string[] = [];
    if (newBookmarksCount > 0) parts.push(`${newBookmarksCount} New`);
    if (changedBookmarksCount > 0) parts.push(`${changedBookmarksCount} Updated`);
    if (mediaOnlyCount > 0) parts.push(`${mediaOnlyCount} Media`);
    if (referenceOnlyCount > 0) parts.push(`${referenceOnlyCount} Linked`);
    return `Save ${parts.join(' + ')}`;
  };

  return (
    <div className="min-h-screen bg-gray-50">
      <div className="container mx-auto px-4 py-8 max-w-6xl">
        <header className="mb-8">
          <h1 className="text-4xl font-bold text-gray-900 mb-2">Save Bookmarks</h1>
          <p className="text-gray-600">
            {isReady ? 'Ready to receive bookmarks via postMessage' : 'Initializing...'}
          </p>
        </header>

        {error && (
          <div className="mb-4 p-4 bg-red-100 border border-red-400 text-red-700 rounded-lg">
            <strong>Error:</strong> {error}
          </div>
        )}

        {successMessage && (
          <div className="mb-4 p-4 bg-green-100 border border-green-400 text-green-700 rounded-lg">
            <strong>Success:</strong> {successMessage}
            <br />
            <span className="text-sm">Redirecting to dashboard...</span>
          </div>
        )}

        <div className="bg-white rounded-lg shadow-md p-6 mb-4">
          <div className="flex items-center justify-between mb-4">
            <div>
              <h2 className="text-xl font-bold text-gray-900">
                Bookmarks Received ({bookmarks.length})
              </h2>
              <div className="flex items-center gap-4 mt-1 text-sm">
                {newBookmarksCount > 0 && (
                  <span className="text-gray-600">
                    <span className="font-semibold text-green-600">{newBookmarksCount}</span> new
                  </span>
                )}
                {changedBookmarksCount > 0 && (
                  <span className="text-blue-600">
                    <span className="font-semibold">{changedBookmarksCount}</span> to update
                  </span>
                )}
                {duplicateBookmarksCount > 0 && (
                  <span className="text-amber-600">
                    <span className="font-semibold">{duplicateBookmarksCount}</span> duplicate{duplicateBookmarksCount > 1 ? 's' : ''}
                  </span>
                )}
                {mediaOnlyCount > 0 && (
                  <span className="text-emerald-700">
                    <span className="font-semibold">{mediaOnlyCount}</span> with media
                  </span>
                )}
                {referenceOnlyCount > 0 && (
                  <span className="text-slate-600">
                    <span className="font-semibold">{referenceOnlyCount}</span> with linked posts
                  </span>
                )}
              </div>
            </div>
            {bookmarks.length > 0 && (
              <button
                onClick={handleSaveAll}
                disabled={isSaving || bookmarksToSaveCount === 0}
                className="bg-blue-600 text-white px-6 py-2 rounded-lg hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
              >
                {saveLabel()}
              </button>
            )}
          </div>

          {bookmarks.length === 0 ? (
            <div className="space-y-6">
              <div className="text-center py-4">
                <p className="text-gray-500 mb-2">
                  {isReady
                    ? 'Waiting for bookmarks data via postMessage...'
                    : 'Initializing message listener...'}
                </p>
              </div>

              <div className="border-t pt-6">
                <p className="text-sm text-gray-400 mb-2">Expected message format:</p>
                <pre className="bg-gray-100 px-4 py-2 rounded-sm text-xs text-left overflow-auto">
{`window.postMessage({
  bookmarksToSave: [{
    platform: "x", // "x", "reddit", "linkedin", etc
    url: "https://x.com/...",
    text: "...",
    author: "@username",
    timestamp: "2025-01-01T00:00:00.000Z",
    media: [{ kind: "photo", remoteUrl: "https://pbs.twimg.com/media/....jpg?name=orig" }],
    references: [{ kind: "quote", url: "https://x.com/someone/status/123" }]
  }]
}, "*");`}
                </pre>
                <p className="text-xs text-gray-500 mt-2">
                  Use <code>platform: "reddit"</code> for Reddit URLs.
                </p>
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              {isCheckingDuplicates && (
                <div className="text-center py-2 text-sm text-gray-500">
                  Checking for duplicates and changes...
                </div>
              )}
              {bookmarks.map((bookmark, index) => {
                const isDuplicate = duplicateIndices.has(index);
                const isChanged = changedIndices.has(index);
                const needsMedia = mediaIndices.has(index);
                const needsReferences = referenceIndices.has(index);
                const isExpanded = expandedBookmarks.has(index);
                const changeDetail = changeDetails[index];

                const toggleExpand = () => {
                  setExpandedBookmarks((prev) => {
                    const next = new Set(prev);
                    if (next.has(index)) {
                      next.delete(index);
                    } else {
                      next.add(index);
                    }
                    return next;
                  });
                };

                return (
                  <BookmarkItem
                    key={index}
                    bookmark={bookmark}
                    index={index}
                    isDuplicate={isDuplicate}
                    isChanged={isChanged}
                    needsMedia={needsMedia}
                    needsReferences={needsReferences}
                    changeDetail={changeDetail}
                    isExpanded={isExpanded}
                    onToggleExpand={toggleExpand}
                  />
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
