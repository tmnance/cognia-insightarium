import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { config } from '../config/env';
import { prisma } from '../db/prismaClient';
import { logger } from '../utils/logger';
import { getStoredMediaFile } from './bookmarkMediaService';
import { reindexBookmarkAndReferencersSafely } from './searchIndexService';

const run = promisify(execFile);

const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const modelDir = path.join(backendRoot, 'data', 'models', 'whisper');
const DEFAULT_MODEL = path.join(modelDir, 'ggml-large-v3-turbo.bin');
const DEFAULT_VAD_MODEL = path.join(modelDir, 'ggml-silero-v5.1.2.bin');

const MAX_TRANSCRIPT = 400_000;
const AUDIO_TIMEOUT_MS = 15 * 60 * 1000;
const WHISPER_TIMEOUT_MS = 4 * 60 * 60 * 1000;
const PARAGRAPH_PAUSE_MS = 2_000;
const PARAGRAPH_CHARS = 600;
const PARAGRAPH_MAX_CHARS = 1_500;
// A segment that is only a sound label, such as [Music] or (applause), is not speech.
const SOUND_LABEL = /^[[(*♪].*[\])*♪]$|^[♪\s]+$/;

export class TranscriptionSetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TranscriptionSetupError';
  }
}

export interface WhisperSegment {
  text?: string;
  offsets?: { from?: number; to?: number };
}

export interface Transcript {
  text: string;
  language: string | null;
}

export interface TranscriptionRun {
  examined: number;
  transcribed: number;
  /** Videos with no audio track or no speech. They are marked so they are not tried again. */
  silent: number;
  failed: number;
  audioSeconds: number;
  remaining: number;
  errors: Array<{ mediaId: string; bookmarkId: string; error: string }>;
}

/** Whisper segments as paragraphs. A pause, or a long run that reaches a sentence end, starts a new one. */
export function segmentsToMarkdown(segments: WhisperSegment[]): string {
  const paragraphs: string[] = [];
  let current = '';
  let previousText = '';
  let lastEnd: number | null = null;
  for (const segment of segments) {
    const text = (segment.text ?? '').replace(/\s+/g, ' ').trim();
    if (!text || SOUND_LABEL.test(text)) continue;
    // A decoder stuck in a loop repeats one segment. Keep the first.
    if (text === previousText) continue;
    previousText = text;

    const start = segment.offsets?.from ?? null;
    const pause = lastEnd != null && start != null ? start - lastEnd : 0;
    const sentenceEnded = /[.!?…]["')\]]?$/.test(current);
    if (
      current &&
      (pause >= PARAGRAPH_PAUSE_MS ||
        (current.length >= PARAGRAPH_CHARS && sentenceEnded) ||
        current.length >= PARAGRAPH_MAX_CHARS)
    ) {
      paragraphs.push(current);
      current = '';
    }
    current = current ? `${current} ${text}` : text;
    lastEnd = segment.offsets?.to ?? lastEnd;
  }
  if (current) paragraphs.push(current);
  return paragraphs.join('\n\n');
}

async function fileExists(file: string): Promise<boolean> {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

function isMissingProgram(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === 'ENOENT';
}

function stderrOf(error: unknown): string {
  const stderr = typeof error === 'object' && error !== null ? (error as { stderr?: unknown }).stderr : null;
  if (typeof stderr === 'string' && stderr.trim()) return stderr.trim();
  return error instanceof Error ? error.message : String(error);
}

async function whisperModels(): Promise<{ model: string; vadModel: string | null }> {
  const model = config.transcription.model || DEFAULT_MODEL;
  if (!(await fileExists(model))) {
    throw new TranscriptionSetupError(
      `Whisper model not found at ${model}. Download ggml-large-v3-turbo.bin there, or set WHISPER_MODEL.`
    );
  }
  const vadModel = config.transcription.vadModel || DEFAULT_VAD_MODEL;
  return { model, vadModel: (await fileExists(vadModel)) ? vadModel : null };
}

/**
 * Speech in a video or audio file as Markdown paragraphs, or null when the file has no audio track or no speech.
 * Runs ffmpeg and whisper.cpp on this machine. Nothing is sent anywhere.
 */
export async function transcribeFile(absolutePath: string): Promise<Transcript | null> {
  const { model, vadModel } = await whisperModels();
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cognia-transcribe-'));
  const wav = path.join(workDir, 'audio.wav');
  const outBase = path.join(workDir, 'transcript');
  try {
    try {
      await run(
        config.transcription.ffmpegBin,
        ['-nostdin', '-loglevel', 'error', '-y', '-i', absolutePath, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wav],
        { timeout: AUDIO_TIMEOUT_MS }
      );
    } catch (error) {
      if (isMissingProgram(error)) {
        throw new TranscriptionSetupError('ffmpeg was not found. Install it, or set FFMPEG_BIN.');
      }
      const message = stderrOf(error);
      if (/does not contain any stream|matches no streams/i.test(message)) return null;
      throw new Error(`Could not extract audio: ${message.slice(0, 300)}`);
    }

    const args = ['-m', model, '-l', 'auto', '-sns', '-np', '-oj', '-of', outBase, '-f', wav];
    if (vadModel) args.push('--vad', '-vm', vadModel);
    try {
      await run(config.transcription.whisperBin, args, { timeout: WHISPER_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
    } catch (error) {
      if (isMissingProgram(error)) {
        throw new TranscriptionSetupError('whisper-cli was not found. Install whisper.cpp, or set WHISPER_BIN.');
      }
      throw new Error(`Speech-to-text failed: ${stderrOf(error).slice(-300)}`);
    }

    const output = JSON.parse(await fs.readFile(`${outBase}.json`, 'utf8')) as {
      result?: { language?: string };
      transcription?: WhisperSegment[];
    };
    const text = segmentsToMarkdown(output.transcription ?? []).slice(0, MAX_TRANSCRIPT);
    if (!text) return null;
    return { text, language: output.result?.language ?? null };
  } finally {
    await fs.rm(workDir, { recursive: true, force: true });
  }
}

/**
 * Transcribe stored videos that have no text yet, shortest first.
 * A video that already has subtitle text is left alone. A setup problem stops the run.
 */
export async function transcribePendingVideos(options?: {
  limit?: number;
  onProgress?: (line: string) => void;
}): Promise<TranscriptionRun> {
  const where = {
    kind: 'video',
    status: 'stored',
    text: null,
    transcribedAt: null,
    bookmark: { deletedAt: null },
  };
  const videos = await prisma.bookmarkMedia.findMany({
    where,
    orderBy: [{ durationMs: 'asc' }, { id: 'asc' }],
    ...(options?.limit ? { take: options.limit } : {}),
  });

  const result: TranscriptionRun = {
    examined: 0,
    transcribed: 0,
    silent: 0,
    failed: 0,
    audioSeconds: 0,
    remaining: 0,
    errors: [],
  };

  for (const video of videos) {
    const seconds = Math.round((video.durationMs ?? 0) / 1000);
    try {
      const file = await getStoredMediaFile(video.bookmarkId, video.id);
      const transcript = await transcribeFile(file.absolutePath);
      await prisma.bookmarkMedia.update({
        where: { id: video.id },
        data: transcript
          ? { text: transcript.text, textSource: 'speech', transcribedAt: new Date() }
          : { transcribedAt: new Date() },
      });
      if (transcript) {
        await reindexBookmarkAndReferencersSafely(video.bookmarkId);
        result.transcribed += 1;
      } else {
        result.silent += 1;
      }
      result.audioSeconds += seconds;
      options?.onProgress?.(
        `${result.examined + 1}/${videos.length} ${seconds}s ${transcript ? `${transcript.text.length} chars` : 'no speech'}`
      );
    } catch (error) {
      if (error instanceof TranscriptionSetupError) throw error;
      const message = error instanceof Error ? error.message : 'Failed to transcribe video';
      logger.error('Failed to transcribe video', { mediaId: video.id, bookmarkId: video.bookmarkId, message });
      result.failed += 1;
      result.errors.push({ mediaId: video.id, bookmarkId: video.bookmarkId, error: message });
      options?.onProgress?.(`${result.examined + 1}/${videos.length} ${seconds}s failed: ${message}`);
    }
    result.examined += 1;
  }

  result.remaining = await prisma.bookmarkMedia.count({ where });
  return result;
}
