import { constants, openAsBlob } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { extname, isAbsolute } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { ApiError, GoogleGenAI, ThinkingLevel } from '@google/genai';

/** An error whose message is safe and useful to show to the user. */
export class UserError extends Error {
  override name = 'UserError';
}

export type AudioFile = { path: string; mimeType: string; sizeBytes: number; mtimeMs: number };

const MIME_TYPES: Record<string, string> = {
  '.mp3': 'audio/mp3',
  '.m4a': 'audio/m4a',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg', // WhatsApp voice notes: Opus inside an Ogg container
  '.flac': 'audio/flac',
  '.webm': 'audio/webm',
};

const MAX_BYTES = 2 * 1024 ** 3; // Gemini Files API per-file limit

export async function validateAudioFile(filePath: string): Promise<AudioFile> {
  if (!isAbsolute(filePath)) {
    throw new UserError(`file_path must be an absolute path, got "${filePath}".`);
  }
  const extension = extname(filePath).toLowerCase();
  const mimeType = MIME_TYPES[extension];
  if (!mimeType) {
    throw new UserError(
      `Unsupported format "${extension || '(none)'}". Use one of: ${Object.keys(MIME_TYPES).join(', ')}.`,
    );
  }
  const info = await stat(filePath).catch(() => {
    throw new UserError(`File not found: ${filePath}. Check the path and try again.`);
  });
  if (!info.isFile()) throw new UserError(`Not a file: ${filePath}.`);
  await access(filePath, constants.R_OK).catch(() => {
    throw new UserError(`Cannot read ${filePath}. Check the file permissions.`);
  });
  if (info.size === 0) throw new UserError(`File is empty: ${filePath}.`);
  if (info.size > MAX_BYTES) {
    throw new UserError(`File is larger than 2 GB, the Gemini upload limit: ${filePath}. Split or compress it.`);
  }
  return { path: filePath, mimeType, sizeBytes: info.size, mtimeMs: info.mtimeMs };
}

export const DEFAULT_MODEL = 'gemini-3.8-flash';

const KEY_URL = 'https://aistudio.google.com/apikey';

/** The part of the SDK we use, so tests can fake it. */
export type GeminiClient = {
  files: Pick<GoogleGenAI['files'], 'upload' | 'get' | 'delete'>;
  models: Pick<GoogleGenAI['models'], 'generateContent'>;
};

export function createClient(apiKey: string | undefined): GeminiClient {
  if (!apiKey?.trim()) {
    throw new UserError(
      `GEMINI_API_KEY is not set. Create a key at ${KEY_URL} and add it to this server's environment.`,
    );
  }
  return new GoogleGenAI({ apiKey: apiKey.trim() });
}

export async function runAudioPrompt(
  client: GeminiClient,
  audio: AudioFile,
  prompt: string,
  signal: AbortSignal,
  { pollMs = 2000, pollTimeoutMs = 5 * 60_000 } = {},
): Promise<string> {
  signal.throwIfAborted();
  const model = process.env.GEMINI_MODEL?.trim() || DEFAULT_MODEL;
  // A Blob, not the path: given a path the SDK also sends the file name.
  const blob = await openAsBlob(audio.path, { type: audio.mimeType });
  let file = await client.files.upload({ file: blob, config: { mimeType: audio.mimeType, abortSignal: signal } });
  const name = file.name!;
  try {
    const deadline = Date.now() + pollTimeoutMs;
    while (file.state === 'PROCESSING') {
      if (Date.now() > deadline) throw new UserError('Gemini took too long to process the file. Try again.');
      await sleep(pollMs, undefined, { signal });
      file = await client.files.get({ name, config: { abortSignal: signal } });
    }
    if (file.state === 'FAILED') {
      throw new UserError('Gemini could not process this audio. The file may be corrupt; try converting it to mp3.');
    }
    signal.throwIfAborted();
    const response = await client.models.generateContent({
      model,
      contents: [{ role: 'user', parts: [{ fileData: { fileUri: file.uri, mimeType: audio.mimeType } }, { text: prompt }] }],
      config: {
        abortSignal: signal,
        store: false,
        ...(model.startsWith('gemini-3') && { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }),
      },
    });
    const text = response.text?.trim();
    const finishReason = response.candidates?.[0]?.finishReason;
    if (!text) {
      const reason = response.promptFeedback?.blockReason ?? finishReason ?? 'unknown';
      throw new UserError(`Gemini returned no text (reason: ${reason}).`);
    }
    return finishReason === 'MAX_TOKENS'
      ? `${text}\n\n[TRUNCATED: the model hit its output limit. Split the audio into shorter parts to get the rest.]`
      : text;
  } finally {
    // Never pass `signal` here: cleanup must run after an abort too.
    await client.files.delete({ name }).catch((error: Error) => {
      console.error(`earshot: could not delete ${name}; Gemini expires it after 48 h. ${error.message}`);
    });
  }
}

export function toUserError(error: unknown): UserError {
  if (error instanceof UserError) return error;
  const { name, message } = error instanceof Error ? error : new Error(String(error));
  if (name === 'AbortError') return new UserError('The request was cancelled.');
  if (error instanceof ApiError) {
    const { status } = error;
    if (status === 401 || status === 403 || /api key/i.test(message)) {
      return new UserError(`Gemini rejected the API key (HTTP ${status}). Check GEMINI_API_KEY at ${KEY_URL}.`);
    }
    if (status === 404) {
      return new UserError(`Gemini did not find the model or resource. Set GEMINI_MODEL to a current model. ${message}`);
    }
    if (status === 429) {
      return new UserError('Gemini quota exceeded. Wait a minute (or until tomorrow for the daily limit) and try again.');
    }
    if (status >= 500) return new UserError(`Gemini is unavailable (HTTP ${status}). Try again shortly.`);
    return new UserError(`Gemini request failed (HTTP ${status}): ${message}`);
  }
  if (/fetch failed|network|ECONN|ENOTFOUND|ETIMEDOUT/i.test(message)) {
    return new UserError(`Network error while contacting Gemini. Check your connection. (${message})`);
  }
  return new UserError(`Unexpected error: ${message}`);
}
