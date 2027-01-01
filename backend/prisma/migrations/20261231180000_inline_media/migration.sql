-- Images inside an article or thread are stored as media rows marked inline,
-- apart from the photos, GIFs, and videos attached to the post itself.
ALTER TABLE "BookmarkMedia" ADD COLUMN "placement" TEXT NOT NULL DEFAULT 'attached';
