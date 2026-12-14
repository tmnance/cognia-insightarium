-- AlterTable
ALTER TABLE "Bookmark" ADD COLUMN     "referencesResolvedAt" TIMESTAMP(3),
ADD COLUMN     "savedDirectly" BOOLEAN NOT NULL DEFAULT true;

-- AlterTable
ALTER TABLE "BookmarkMedia" ADD COLUMN     "text" TEXT,
ADD COLUMN     "textSource" TEXT;

-- CreateTable
CREATE TABLE "BookmarkReference" (
    "id" TEXT NOT NULL,
    "fromBookmarkId" TEXT NOT NULL,
    "toBookmarkId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BookmarkReference_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "BookmarkReference_fromBookmarkId_idx" ON "BookmarkReference"("fromBookmarkId");

-- CreateIndex
CREATE INDEX "BookmarkReference_toBookmarkId_idx" ON "BookmarkReference"("toBookmarkId");

-- CreateIndex
CREATE UNIQUE INDEX "BookmarkReference_fromBookmarkId_toBookmarkId_key" ON "BookmarkReference"("fromBookmarkId", "toBookmarkId");

-- AddForeignKey
ALTER TABLE "BookmarkReference" ADD CONSTRAINT "BookmarkReference_fromBookmarkId_fkey" FOREIGN KEY ("fromBookmarkId") REFERENCES "Bookmark"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BookmarkReference" ADD CONSTRAINT "BookmarkReference_toBookmarkId_fkey" FOREIGN KEY ("toBookmarkId") REFERENCES "Bookmark"("id") ON DELETE CASCADE ON UPDATE CASCADE;
