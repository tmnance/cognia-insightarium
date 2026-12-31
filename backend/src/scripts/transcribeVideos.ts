import '../config/env';
import { prisma } from '../db/prismaClient';
import { transcribePendingVideos } from '../services/videoTranscriptionService';

// Usage: npm run media:transcribe [-- --limit 10]
const limitIndex = process.argv.indexOf('--limit');
const limit = limitIndex === -1 ? undefined : Number(process.argv[limitIndex + 1]);
if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
  console.error('--limit must be a whole number of 1 or more');
  process.exit(1);
}

let failed = false;
try {
  const result = await transcribePendingVideos({ limit, onProgress: (line) => console.log(line) });
  console.log(JSON.stringify(result, null, 2));
  failed = result.failed > 0;
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  failed = true;
}

await prisma.$disconnect();
if (failed) process.exit(1);
