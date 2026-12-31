import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { UserError, validateAudioFile } from '../src/gemini.js';

let dir: string;
const file = async (name: string, content = 'x') => {
  const path = join(dir, name);
  await writeFile(path, content);
  return path;
};
const rejects = (path: string, pattern: RegExp) =>
  assert.rejects(validateAudioFile(path), (err) => err instanceof UserError && pattern.test(err.message));

before(async () => { dir = await mkdtemp(join(tmpdir(), 'earshot-')); });
after(() => rm(dir, { recursive: true, force: true }));

for (const [ext, mime] of [
  ['.mp3', 'audio/mp3'], ['.m4a', 'audio/m4a'], ['.wav', 'audio/wav'], ['.ogg', 'audio/ogg'],
  ['.opus', 'audio/ogg'], ['.flac', 'audio/flac'], ['.webm', 'audio/webm'],
]) {
  test(`accepts ${ext} as ${mime}`, async () => {
    const path = await file(`a${ext}`, 'abc');
    const audio = await validateAudioFile(path);
    assert.equal(audio.mimeType, mime);
    assert.equal(audio.path, path);
    assert.equal(audio.sizeBytes, 3);
    assert.ok(audio.mtimeMs > 0);
  });
}

test('accepts uppercase extensions and paths with spaces and accents', async () => {
  const path = await file('Reunión del área 2.M4A');
  assert.equal((await validateAudioFile(path)).mimeType, 'audio/m4a');
});

test('rejects a relative path', () => rejects('meeting.mp3', /absolute.*meeting\.mp3/i));
test('rejects a missing file', () => rejects(join(dir, 'nope.mp3'), /not found.*nope\.mp3/i));
test('rejects a directory', async () => {
  await mkdir(join(dir, 'folder.mp3'));
  await rejects(join(dir, 'folder.mp3'), /not a file/i);
});
test('rejects an unsupported extension and lists the valid ones', async () =>
  rejects(await file('notes.txt'), /unsupported.*\.txt.*\.mp3.*\.opus/i));
test('rejects an empty file', async () => rejects(await file('empty.mp3', ''), /empty/i));
test('rejects a file over 2 GB', async () => {
  const path = await file('huge.wav');
  await truncate(path, 2 * 1024 ** 3 + 1); // sparse file, takes no disk
  await rejects(path, /2 GB/);
});
