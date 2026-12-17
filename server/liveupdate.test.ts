import { SCRATCH } from './testenv.ts';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Starting an update: a lost request does not block later ones, and a request during the last run's tail waits for it. */

process.env.HELM_LIVE_UPDATE_REPO = '/nonexistent';
process.env.HELM_LIVE_UPDATE_DIR = join(SCRATCH, 'live');

const lu = await import('./liveupdate.ts');
const { LIVE, _internal, readStatus, startLiveUpdate } = lu;

let running = new Set<string>();
let started: string[] = [];
_internal.allowTestWrites(true);
_internal.setUnitCheck(async (u) => running.has(u));
_internal.setStartUnit(async (u) => void started.push(u));
_internal.setTailPoll(5, 400);

const put = (s: object) => {
  mkdirSync(LIVE.dir, { recursive: true });
  writeFileSync(join(LIVE.dir, 'status.json'), JSON.stringify({ id: 'old', kind: 'update', message: '', log: '', fromRev: '', toRev: '', startedAt: 0, ...s }));
};
const until = async (ok: () => boolean) => {
  for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setTimeout(r, 5));
};

beforeEach(() => {
  running = new Set();
  started = [];
});

test('a fresh request whose unit has not shown up yet still blocks a second press', async () => {
  put({ stage: 'requested', updatedAt: Date.now() - 5000 });
  assert.equal(await startLiveUpdate('update'), 'An update is already running.');
  assert.deepEqual(started, []);
});

test('a requested status with no unit running after a minute is stale: replaced and started', async () => {
  put({ stage: 'requested', updatedAt: Date.now() - 2 * 60 * 1000 });
  assert.equal(await lu.orphaned(readStatus()), true);
  assert.equal(await startLiveUpdate('update'), null);
  assert.deepEqual(started, [LIVE.updateUnit]);
  const s = readStatus()!;
  assert.notEqual(s.id, 'old');
  assert.equal(s.stage, 'requested');
});

test('a dead run mid-build is stale too; a live one is not', async () => {
  put({ stage: 'building', updatedAt: Date.now() - 5 * 60 * 1000 });
  running.add(LIVE.updateUnit);
  assert.equal(await lu.orphaned(readStatus()), false);
  assert.equal(await startLiveUpdate('update'), 'An update is already running.');
  running.clear();
  assert.equal(await lu.orphaned(readStatus()), true);
  assert.equal(await startLiveUpdate('update'), null);
  assert.deepEqual(started, [LIVE.updateUnit]);
});

test('a request during the previous run\'s tail (garbage collection) starts once that run has exited', async () => {
  put({ stage: 'healthy', updatedAt: Date.now() - 1000 });
  running.add(LIVE.updateUnit);
  assert.equal(await startLiveUpdate('update'), null);
  const s = readStatus()!;
  assert.equal(s.stage, 'requested');
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(started, [], 'not started while the last run still exits');
  // Never two at once: a second press while it waits is refused.
  assert.equal(await startLiveUpdate('update'), 'An update is already running.');
  running.clear();
  await until(() => started.length > 0);
  assert.deepEqual(started, [LIVE.updateUnit]);
  assert.equal(readStatus()!.id, s.id);
});

test('a tail that never ends fails the request instead of leaving it requested', async () => {
  _internal.setTailPoll(1, 3);
  put({ stage: 'healthy', updatedAt: Date.now() - 1000 });
  running.add(LIVE.updateUnit);
  assert.equal(await startLiveUpdate('update'), null);
  await until(() => readStatus()!.stage === 'failed');
  assert.equal(readStatus()!.stage, 'failed');
  assert.deepEqual(started, []);
  _internal.setTailPoll(5, 400);
});

test('versionInfo shows a lost request as not started and not busy', async () => {
  put({ stage: 'requested', updatedAt: Date.now() - 2 * 60 * 1000 });
  const info = await lu.versionInfo({ mode: 'all', up: true, rev: '', hash: '', working: 0, stamp: '' });
  assert.equal(info.busy, false);
  assert.equal(info.status!.stage, 'requested');
  put({ stage: 'building', updatedAt: Date.now() - 2 * 60 * 1000 });
  const dead = await lu.versionInfo({ mode: 'all', up: true, rev: '', hash: '', working: 0, stamp: '' });
  assert.equal(dead.busy, false);
  assert.equal(dead.status!.stage, 'failed');
});
