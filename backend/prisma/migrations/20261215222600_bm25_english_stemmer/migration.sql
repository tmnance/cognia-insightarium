-- Stem post text so exercise/exercises/exercised share a token and rank together.
-- Author and tags stay unstemmed so a tag name is not folded into a shorter word.
DROP INDEX "BookmarkSearch_paradedb_idx";

CREATE INDEX "BookmarkSearch_paradedb_idx" ON "BookmarkSearch" USING paradedb (
    "bookmarkId",
    (caption::pdb.simple('stemmer=english', 'pnorms=true')),
    (author::pdb.simple('pnorms=true')),
    (tags::pdb.simple('pnorms=true')),
    ("mediaText"::pdb.simple('stemmer=english', 'pnorms=true')),
    ("quoteText"::pdb.simple('stemmer=english', 'pnorms=true')),
    ("linkText"::pdb.simple('stemmer=english', 'pnorms=true')),
    (source::pdb.literal)
);
