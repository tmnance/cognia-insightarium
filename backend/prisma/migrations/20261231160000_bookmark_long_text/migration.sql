-- Full text of X articles and threads. The caption stays as the sync wrote it,
-- so a later sync does not overwrite the long text with the page's preview.
ALTER TABLE "Bookmark" ADD COLUMN     "longText" TEXT,
ADD COLUMN     "longTextSource" TEXT,
ADD COLUMN     "longTextResolvedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "BookmarkSearch" ADD COLUMN     "longText" TEXT NOT NULL DEFAULT '';

-- Rebuild the BM25 index with the long text as its own field.
DROP INDEX "BookmarkSearch_paradedb_idx";

CREATE INDEX "BookmarkSearch_paradedb_idx" ON "BookmarkSearch" USING paradedb (
    "bookmarkId",
    (caption::pdb.simple('stemmer=english', 'pnorms=true')),
    (author::pdb.simple('pnorms=true')),
    (tags::pdb.simple('pnorms=false')),
    ("longText"::pdb.simple('stemmer=english', 'pnorms=true')),
    ("mediaText"::pdb.simple('stemmer=english', 'pnorms=true')),
    ("quoteText"::pdb.simple('stemmer=english', 'pnorms=true')),
    ("linkText"::pdb.simple('stemmer=english', 'pnorms=true')),
    (source::pdb.literal)
);
