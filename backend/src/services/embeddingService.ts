import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { env, pipeline, type FeatureExtractionPipeline } from '@huggingface/transformers';
import { logger } from '../utils/logger';

/** Local multilingual model. Bookmark text is not sent to the tagging LLM. */
const MODEL_ID = 'Xenova/multilingual-e5-small';
const DIMENSIONS = 384;
const BATCH_SIZE = 16;

const cacheDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../data/models');
env.cacheDir = cacheDir;

type EmbeddingTensor = { data: ArrayLike<number>; dims: number[] };

let extractorPromise: Promise<FeatureExtractionPipeline> | null = null;

async function extractor(): Promise<FeatureExtractionPipeline> {
  if (!extractorPromise) {
    logger.info('Loading local embedding model', { model: MODEL_ID });
    extractorPromise = pipeline('feature-extraction', MODEL_ID, { dtype: 'q8' }).catch((error: unknown) => {
      extractorPromise = null;
      throw error;
    });
  }
  return extractorPromise;
}

function rowsFromTensor(tensor: EmbeddingTensor, count: number): number[][] {
  const width = tensor.dims[tensor.dims.length - 1];
  if (width !== DIMENSIONS) {
    throw new Error(`Expected ${DIMENSIONS}-dimensional embeddings, got ${width}`);
  }
  const rows: number[][] = [];
  for (let i = 0; i < count; i++) {
    const row: number[] = [];
    for (let j = 0; j < width; j++) row.push(Number(tensor.data[i * width + j]));
    rows.push(row);
  }
  return rows;
}

export function vectorLiteral(values: number[]): string {
  if (values.length !== DIMENSIONS) {
    throw new Error(`Expected ${DIMENSIONS} dimensions, got ${values.length}`);
  }
  return `[${values.map((value) => (Number.isFinite(value) ? value.toFixed(8) : '0')).join(',')}]`;
}

/** E5 document embeddings. `passage:` is the prefix the model was trained with. */
export async function embedPassages(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];
  const model = await extractor();
  const vectors: number[][] = [];
  for (let offset = 0; offset < texts.length; offset += BATCH_SIZE) {
    const batch = texts.slice(offset, offset + BATCH_SIZE).map((text) => `passage: ${text}`);
    const output = (await model(batch, { pooling: 'mean', normalize: true })) as EmbeddingTensor;
    vectors.push(...rowsFromTensor(output, batch.length));
  }
  return vectors;
}

/** E5 query embedding. `query:` is the prefix the model was trained with. */
export async function embedQuery(text: string): Promise<number[]> {
  const model = await extractor();
  const output = (await model(`query: ${text}`, { pooling: 'mean', normalize: true })) as EmbeddingTensor;
  return rowsFromTensor(output, 1)[0];
}
