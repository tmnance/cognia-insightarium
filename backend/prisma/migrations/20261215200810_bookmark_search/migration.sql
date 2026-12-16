-- ParadeDB BM25 (pg_search), pgvector for embeddings, pg_trgm for partial URL and author matches.
CREATE EXTENSION IF NOT EXISTS pg_search;
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- AlterTable
ALTER TABLE "Bookmark" ADD COLUMN     "searchDirty" BOOLEAN NOT NULL DEFAULT true;

-- CreateTable
CREATE TABLE "BookmarkSearch" (
    "bookmarkId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "caption" TEXT NOT NULL DEFAULT '',
    "author" TEXT NOT NULL DEFAULT '',
    "tags" TEXT NOT NULL DEFAULT '',
    "mediaText" TEXT NOT NULL DEFAULT '',
    "quoteText" TEXT NOT NULL DEFAULT '',
    "linkText" TEXT NOT NULL DEFAULT '',
    "url" TEXT NOT NULL DEFAULT '',
    "searchText" TEXT NOT NULL DEFAULT '',

    CONSTRAINT "BookmarkSearch_pkey" PRIMARY KEY ("bookmarkId")
);

-- CreateTable
CREATE TABLE "BookmarkSearchChunk" (
    "id" TEXT NOT NULL,
    "bookmarkId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "sourceId" TEXT NOT NULL DEFAULT '',
    "text" TEXT NOT NULL,
    "embedding" vector(384),

    CONSTRAINT "BookmarkSearchChunk_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "BookmarkSearchChunk_bookmarkId_idx" ON "BookmarkSearchChunk"("bookmarkId");

-- CreateIndex
CREATE INDEX "Bookmark_searchDirty_idx" ON "Bookmark"("searchDirty");

-- AddForeignKey
ALTER TABLE "BookmarkSearch" ADD CONSTRAINT "BookmarkSearch_bookmarkId_fkey" FOREIGN KEY ("bookmarkId") REFERENCES "Bookmark"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BookmarkSearchChunk" ADD CONSTRAINT "BookmarkSearchChunk_bookmarkId_fkey" FOREIGN KEY ("bookmarkId") REFERENCES "BookmarkSearch"("bookmarkId") ON DELETE CASCADE ON UPDATE CASCADE;

-- BM25 index. Boosts are applied at query time. source is a literal so filters can sit on the same index.
CREATE INDEX "BookmarkSearch_paradedb_idx" ON "BookmarkSearch" USING paradedb (
    "bookmarkId",
    (caption::pdb.simple('pnorms=true')),
    (author::pdb.simple('pnorms=true')),
    (tags::pdb.simple('pnorms=true')),
    ("mediaText"::pdb.simple('pnorms=true')),
    ("quoteText"::pdb.simple('pnorms=true')),
    ("linkText"::pdb.simple('pnorms=true')),
    (source::pdb.literal)
);

-- Substring matches for URLs, handles, and the combined document.
CREATE INDEX "BookmarkSearch_searchText_trgm_idx" ON "BookmarkSearch" USING gin ("searchText" gin_trgm_ops);
CREATE INDEX "BookmarkSearch_url_trgm_idx" ON "BookmarkSearch" USING gin (url gin_trgm_ops);
CREATE INDEX "BookmarkSearch_author_trgm_idx" ON "BookmarkSearch" USING gin (author gin_trgm_ops);

-- pgvector HNSW. Do not index this column with ParadeDB's vector index.
CREATE INDEX "BookmarkSearchChunk_embedding_hnsw_idx" ON "BookmarkSearchChunk" USING hnsw (embedding vector_cosine_ops);
