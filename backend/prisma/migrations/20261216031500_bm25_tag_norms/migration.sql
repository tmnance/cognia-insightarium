-- Length-normalize post text more than tag names. A short tag should not be
-- scaled like a long caption. Author and tags stay unstemmed.
DROP INDEX "BookmarkSearch_paradedb_idx";

CREATE INDEX "BookmarkSearch_paradedb_idx" ON "BookmarkSearch" USING paradedb (
    "bookmarkId",
    (caption::pdb.simple('stemmer=english', 'pnorms=true')),
    (author::pdb.simple('pnorms=true')),
    (tags::pdb.simple('pnorms=false')),
    ("mediaText"::pdb.simple('stemmer=english', 'pnorms=true')),
    ("quoteText"::pdb.simple('stemmer=english', 'pnorms=true')),
    ("linkText"::pdb.simple('stemmer=english', 'pnorms=true')),
    (source::pdb.literal)
);
