import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { ApiError } from '@google/genai';
import {
  type AudioFile, type GeminiClient, UserError, createClient, runAudioPrompt, toUserError,
  validateAudioFile,
} from '../src/gemini.js';

let dir: string;
let audio: AudioFile;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'earshot-'));
  const path = join(dir, 'Reunión 🎙️.m4a');
  await writeFile(path, 'abc');
  audio = await validateAudioFile(path);
});
after(() => rm(dir, { recursive: true, force: true }));

type Fake = {
  state?: string;
  states?: string[];
  response?: unknown;
  generate?: (params: any) => Promise<unknown>;
  deleteError?: Error;
};
function fake(opts: Fake = {}) {
  const calls = { upload: [] as any[], get: 0, generate: [] as any[], deleted: [] as string[] };
  const states = [...(opts.states ?? [])];
  const file = (state: string) => ({ name: 'files/1', uri: 'https://files/1', mimeType: 'audio/m4a', state });
  const client = {
    files: {
      upload: async (p: any) => { calls.upload.push(p); return file(opts.state ?? 'ACTIVE'); },
      get: async () => { calls.get++; return file(states.shift() ?? 'ACTIVE'); },
      delete: async (p: any) => {
        calls.deleted.push(p.name);
        if (opts.deleteError) throw opts.deleteError;
        return {};
      },
    },
    models: {
      generateContent: async (p: any) => {
        calls.generate.push(p);
        if (opts.generate) return opts.generate(p);
        return opts.response ?? { text: 'hello', candidates: [{ finishReason: 'STOP' }] };
      },
    },
  } as unknown as GeminiClient;
  return { client, calls };
}
const run = (client: GeminiClient, signal = new AbortController().signal) =>
  runAudioPrompt(client, audio, 'PROMPT', signal, { pollMs: 1, pollTimeoutMs: 50 });

test('returns the text and deletes the uploaded file', async () => {
  const { client, calls } = fake();
  assert.equal(await run(client), 'hello');
  assert.deepEqual(calls.deleted, ['files/1']);
});

test('uploads a Blob so the file name is never sent', async () => {
  const { client, calls } = fake();
  await run(client);
  const { file, config } = calls.upload[0];
  assert.ok(file instanceof Blob);
  assert.equal(config.mimeType, 'audio/m4a');
  assert.equal(config.displayName, undefined);
});

test('asks for no storage and low thinking on the default model', async () => {
  delete process.env.GEMINI_MODEL;
  const { client, calls } = fake();
  await run(client);
  const request = calls.generate[0];
  assert.equal(request.model, 'gemini-3.8-flash');
  assert.equal(request.config.store, false);
  assert.equal(request.config.thinkingConfig.thinkingLevel, 'LOW');
});

test('uses GEMINI_MODEL and omits thinkingLevel outside Gemini 3', async () => {
  process.env.GEMINI_MODEL = 'gemini-2.5-flash-lite';
  const { client, calls } = fake();
  await run(client).finally(() => delete process.env.GEMINI_MODEL);
  assert.equal(calls.generate[0].model, 'gemini-2.5-flash-lite');
  assert.equal(calls.generate[0].config.thinkingConfig, undefined);
});

test('waits until the file is ACTIVE', async () => {
  const { client, calls } = fake({ state: 'PROCESSING', states: ['PROCESSING', 'ACTIVE'] });
  await run(client);
  assert.equal(calls.get, 2);
});

for (const [label, opts] of [
  ['the file ends up FAILED', { state: 'PROCESSING', states: ['FAILED'] }],
  ['the file never leaves PROCESSING', { state: 'PROCESSING', states: Array(1000).fill('PROCESSING') }],
  ['generateContent fails', { generate: async () => { throw new Error('boom'); } }],
  ['the response is empty', { response: { text: '', candidates: [{ finishReason: 'SAFETY' }] } }],
] as [string, Fake][]) {
  test(`deletes the file when ${label}`, async () => {
    const { client, calls } = fake(opts);
    await assert.rejects(run(client));
    assert.deepEqual(calls.deleted, ['files/1']);
  });
}

test('deletes the file when aborted mid-request', async () => {
  const controller = new AbortController();
  const { client, calls } = fake({
    generate: async (p) => {
      controller.abort();
      p.config.abortSignal.throwIfAborted();
    },
  });
  await assert.rejects(run(client, controller.signal), { name: 'AbortError' });
  assert.deepEqual(calls.deleted, ['files/1']);
});

test('does not upload when already aborted', async () => {
  const { client, calls } = fake();
  await assert.rejects(run(client, AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(calls.upload.length, 0);
});

test('keeps the result when deletion fails', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  const { client } = fake({ deleteError: new Error('nope') });
  assert.equal(await run(client), 'hello');
  assert.equal(log.mock.callCount(), 1);
});

test('warns when the output was truncated', async () => {
  const { client } = fake({ response: { text: 'partial', candidates: [{ finishReason: 'MAX_TOKENS' }] } });
  assert.match(await run(client), /^partial[\s\S]*TRUNCATED/);
});

test('reports why a response is empty', async () => {
  const { client } = fake({ response: { promptFeedback: { blockReason: 'OTHER' } } });
  await assert.rejects(run(client), (e) => e instanceof UserError && /OTHER/.test(e.message));
});

test('createClient explains a missing key', () => {
  for (const key of [undefined, '', '  ']) {
    assert.throws(() => createClient(key), /GEMINI_API_KEY.*aistudio\.google\.com/);
  }
});

for (const [label, error, pattern] of [
  ['invalid key', new ApiError({ status: 400, message: 'API key not valid' }), /rejected the API key/],
  ['forbidden', new ApiError({ status: 403, message: 'denied' }), /rejected the API key/],
  ['unknown model', new ApiError({ status: 404, message: 'model not found' }), /GEMINI_MODEL/],
  ['quota', new ApiError({ status: 429, message: 'quota' }), /quota/i],
  ['server error', new ApiError({ status: 503, message: 'x' }), /503.*try again/i],
  ['other API error', new ApiError({ status: 400, message: 'bad audio' }), /400.*bad audio/],
  ['network', new TypeError('fetch failed'), /network/i],
  ['abort', new DOMException('aborted', 'AbortError'), /cancelled/i],
] as [string, unknown, RegExp][]) {
  test(`maps ${label}`, () => {
    const mapped = toUserError(error);
    assert.ok(mapped instanceof UserError);
    assert.match(mapped.message, pattern);
  });
}
