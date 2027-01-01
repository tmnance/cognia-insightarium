-- Record the outcome of the last X post lookup, so a post that is gone
-- can be told apart from a post that was found and has nothing attached.
ALTER TABLE "Bookmark" ADD COLUMN "lookupUnavailable" TEXT;
ALTER TABLE "Bookmark" ADD COLUMN "lookupCheckedAt" TIMESTAMP(3);
