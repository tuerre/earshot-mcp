import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { extname, isAbsolute } from 'node:path';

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
