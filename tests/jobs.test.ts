import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { JobStore } from '../src/jobs.js';

const store = (waitMs = 20, ttlMs = 60_000) => new JobStore({ waitMs, ttlMs });
function deferred() {
  let resolve!: (v: string) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<string>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('returns the result when the work finishes in time', async () => {
  assert.deepEqual(await store().start('k', async () => 'ok'), { status: 'done', text: 'ok' });
});

test('returns running, then the result through wait', async () => {
  const jobs = store();
  const work = deferred();
  const first = await jobs.start('k', () => work.promise);
  assert.equal(first.status, 'running');
  assert.ok(first.status === 'running' && first.jobId);
  work.resolve('later');
  assert.deepEqual(await jobs.wait(first.jobId), { status: 'done', text: 'later' });
});

test('the same key while running or done runs the work once', async () => {
  const jobs = store();
  const work = deferred();
  let runs = 0;
  const run = () => jobs.start('k', () => { runs++; return work.promise; });
  const [a, b] = await Promise.all([run(), run()]);
  assert.ok(a.status === 'running' && b.status === 'running');
  assert.equal(a.jobId, b.jobId);
  work.resolve('once');
  await jobs.wait(a.jobId);
  assert.deepEqual(await run(), { status: 'done', text: 'once' });
  assert.equal(runs, 1);
});

test('a failed job reports the message and can be retried', async () => {
  const jobs = store();
  assert.deepEqual(await jobs.start('k', async () => { throw new Error('bad'); }), { status: 'error', message: 'bad' });
  assert.deepEqual(await jobs.start('k', async () => 'ok'), { status: 'done', text: 'ok' });
});

test('a failure after the wait is kept for get_result, with no unhandled rejection', async () => {
  const jobs = store();
  const work = deferred();
  const first = await jobs.start('k', () => work.promise);
  assert.ok(first.status === 'running');
  work.reject(new Error('late failure'));
  await sleep(5);
  assert.deepEqual(await jobs.wait(first.jobId), { status: 'error', message: 'late failure' });
});

test('wait returns undefined for an unknown id', async () => {
  assert.equal(await store().wait('nope'), undefined);
});

test('finished results expire', async () => {
  const jobs = store(20, 10);
  let runs = 0;
  const run = () => jobs.start('k', async () => String(++runs));
  await run();
  await sleep(30);
  assert.deepEqual(await run(), { status: 'done', text: '2' });
});

test('shutdown aborts running work and waits for its cleanup', async () => {
  const jobs = store();
  let cleaned = false;
  await jobs.start('k', async (signal) => {
    try {
      await sleep(10_000, undefined, { signal });
      return 'no';
    } finally {
      await sleep(30);
      cleaned = true;
    }
  });
  await jobs.shutdown(1000);
  assert.equal(cleaned, true);
  assert.equal((await jobs.start('k2', async () => 'x')).status, 'error');
});

test('shutdown gives up after the timeout', async () => {
  const jobs = store();
  await jobs.start('k', () => new Promise(() => {}));
  const started = Date.now();
  await jobs.shutdown(30);
  assert.ok(Date.now() - started < 500);
});
