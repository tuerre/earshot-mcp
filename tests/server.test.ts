import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { after, before, beforeEach, test } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const ENTRY = ['--import', 'tsx', resolve('src/index.ts')];

// A stand-in for the Gemini HTTP API, so the real SDK runs end to end.
let gemini: Server;
let baseUrl: string;
let dir: string;
let audio: string;
let log: string[] = [];
let generateDelayMs = 0;
let uploadHeaders: string[] = [];

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'earshot-'));
  audio = join(dir, 'private name.mp3');
  await writeFile(audio, 'abc');
  gemini = createServer((req, res) => {
    req.resume();
    req.on('end', async () => {
      const url = req.url!;
      const send = (body: unknown, headers: Record<string, string> = {}) => {
        res.writeHead(200, { 'content-type': 'application/json', ...headers });
        res.end(JSON.stringify(body));
      };
      const file = { name: 'files/abc', uri: 'https://example.test/files/abc', state: 'ACTIVE' };
      if (url.startsWith('/upload/') && req.headers['x-goog-upload-command'] === 'start') {
        uploadHeaders = req.rawHeaders;
        send({}, { 'x-goog-upload-url': `${baseUrl}/upload/session` });
      } else if (url.startsWith('/upload/session')) {
        log.push('upload');
        send({ file }, { 'x-goog-upload-status': 'final' });
      } else if (url.includes(':generateContent')) {
        log.push('generate');
        await sleep(generateDelayMs);
        send({ candidates: [{ content: { parts: [{ text: '[00:00] Speaker 1: hi' }] }, finishReason: 'STOP' }] });
      } else if (req.method === 'DELETE') {
        log.push('delete');
        send({});
      } else {
        res.writeHead(404).end();
      }
    });
  });
  await new Promise<void>((done) => gemini.listen(0, '127.0.0.1', done));
  baseUrl = `http://127.0.0.1:${(gemini.address() as AddressInfo).port}`;
});
after(async () => {
  gemini.closeAllConnections();
  gemini.close();
  await rm(dir, { recursive: true, force: true });
});
beforeEach(() => { log = []; generateDelayMs = 0; });

const env = (extra: Record<string, string> = {}) => ({
  PATH: process.env.PATH!,
  GEMINI_API_KEY: 'test-key',
  GOOGLE_GEMINI_BASE_URL: baseUrl,
  NO_PROXY: '127.0.0.1',
  ...extra,
});

async function connect(extra: Record<string, string> = {}) {
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ENTRY, env: env(extra) }));
  return client;
}
async function call(client: Client, name: string, args: Record<string, unknown>) {
  const result: any = await client.callTool({ name, arguments: args });
  return { isError: Boolean(result.isError), text: result.content[0].text as string };
}
async function until(condition: () => boolean, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!condition()) {
    assert.ok(Date.now() < deadline, `timed out; log: ${log}`);
    await sleep(20);
  }
}

test('lists the three tools with the large result annotation', async () => {
  const client = await connect();
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ['analyze_meeting', 'get_result', 'transcribe_audio']);
  for (const tool of tools) assert.equal(tool._meta?.['anthropic/maxResultSizeChars'], 500000);
  assert.equal(tools.find((t) => t.name === 'transcribe_audio')!.annotations?.readOnlyHint, false);
  await client.close();
});

test('transcribes end to end, deletes the upload and never sends the file name', async () => {
  const client = await connect();
  const result = await call(client, 'transcribe_audio', { file_path: audio });
  assert.deepEqual(result, { isError: false, text: '[00:00] Speaker 1: hi' });
  assert.deepEqual(log, ['upload', 'generate', 'delete']);
  assert.ok(!uploadHeaders.join('\n').includes('private'));
  await client.close();
});

test('a slow request returns a job_id that get_result resolves', async () => {
  generateDelayMs = 600;
  const client = await connect({ EARSHOT_WAIT_SECONDS: '0.1' });
  const first = await call(client, 'analyze_meeting', { file_path: audio });
  const jobId = /job_id "([^"]+)"/.exec(first.text)?.[1];
  assert.ok(jobId, first.text);
  const again = await call(client, 'analyze_meeting', { file_path: audio });
  assert.match(again.text, new RegExp(jobId));
  await until(() => log.includes('delete'));
  assert.equal((await call(client, 'get_result', { job_id: jobId })).text, '[00:00] Speaker 1: hi');
  assert.equal(log.filter((entry) => entry === 'upload').length, 1);
  await client.close();
});

test('closing the client mid-job still deletes the upload', async () => {
  generateDelayMs = 3000;
  const client = await connect({ EARSHOT_WAIT_SECONDS: '0.1' });
  await call(client, 'transcribe_audio', { file_path: audio });
  await until(() => log.includes('generate'));
  await client.close();
  await until(() => log.includes('delete'));
});

test('reports clear errors', async () => {
  const client = await connect({ GEMINI_API_KEY: '' });
  const cases: [string, Record<string, unknown>, RegExp][] = [
    ['transcribe_audio', { file_path: audio }, /GEMINI_API_KEY is not set/],
    ['transcribe_audio', { file_path: join(dir, 'no.mp3') }, /File not found/],
    ['analyze_meeting', { file_path: audio, mode: 'custom' }, /custom_prompt/],
    ['get_result', { job_id: 'nope' }, /Unknown job_id/],
  ];
  for (const [name, args, pattern] of cases) {
    const result = await call(client, name, args);
    assert.equal(result.isError, true, result.text);
    assert.match(result.text, pattern);
  }
  assert.deepEqual(log, []);
  await client.close();
});

test('writes only protocol messages to stdout', async () => {
  const child = spawn(process.execPath, ENTRY, { env: env() });
  let stdout = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  const send = (message: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
  send({ method: 'notifications/initialized' });
  send({ id: 2, method: 'tools/call', params: { name: 'transcribe_audio', arguments: { file_path: audio } } });
  await until(() => stdout.includes('"id":2'), 10_000);
  child.stdin.end();
  await new Promise((done) => child.on('exit', done));
  for (const line of stdout.trim().split('\n')) assert.equal(JSON.parse(line).jsonrpc, '2.0');
});
