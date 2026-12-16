import '../config/env';
import { prisma } from '../db/prismaClient';
import { reindexBookmark } from '../services/searchIndexService';

const dirty = await prisma.bookmark.findMany({
  where: { searchDirty: true },
  select: { id: true },
});

let failed = 0;
for (let index = 0; index < dirty.length; index++) {
  const id = dirty[index].id;
  try {
    await reindexBookmark(id);
  } catch (error) {
    failed += 1;
    console.error(`Failed to reindex ${id}`, error);
  }
  if ((index + 1) % 50 === 0 || index + 1 === dirty.length) {
    console.log(`Reindexed ${index + 1 - failed} of ${dirty.length} (${failed} failed)`);
  }
}

await prisma.$disconnect();
if (failed > 0) process.exit(1);
