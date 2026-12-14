-- AlterTable
ALTER TABLE "Bookmark" ADD COLUMN     "mediaResolvedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "BookmarkMedia" (
    "id" TEXT NOT NULL,
    "bookmarkId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "externalKey" TEXT NOT NULL,
    "remoteUrl" TEXT,
    "posterUrl" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "storagePath" TEXT,
    "mimeType" TEXT,
    "byteSize" INTEGER,
    "width" INTEGER,
    "height" INTEGER,
    "durationMs" INTEGER,
    "error" TEXT,
    "fetchedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BookmarkMedia_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "BookmarkMedia_bookmarkId_idx" ON "BookmarkMedia"("bookmarkId");

-- CreateIndex
CREATE INDEX "BookmarkMedia_status_idx" ON "BookmarkMedia"("status");

-- CreateIndex
CREATE UNIQUE INDEX "BookmarkMedia_bookmarkId_externalKey_key" ON "BookmarkMedia"("bookmarkId", "externalKey");

-- AddForeignKey
ALTER TABLE "BookmarkMedia" ADD CONSTRAINT "BookmarkMedia_bookmarkId_fkey" FOREIGN KEY ("bookmarkId") REFERENCES "Bookmark"("id") ON DELETE CASCADE ON UPDATE CASCADE;
