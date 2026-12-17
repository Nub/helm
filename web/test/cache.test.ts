import { test } from 'node:test';
import assert from 'node:assert/strict';

// The device cache (web/src/cache.ts): answers kept per path, written after a pause, the least recently used evicted
// past the cap, all dropped when the format changes and on sign-out. Run on its in-memory store.
const mem = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
};
const c = await import('../src/cache.ts');
const rec = (key: string, size = 10, at = 1) => ({ key, text: JSON.stringify({ x: 'y'.repeat(size) }), etag: `"${key}"`, at });

test('an answer is kept per path and comes back', async () => {
  const b = c.memoryBackend();
  c.useBackend(b);
  c.writeCached(rec('/api/projects/p1'));
  assert.equal((await c.readCached('/api/projects/p1'))?.etag, '"/api/projects/p1"', 'waiting writes are read back');
  await c.flushCache();
  assert.ok(b.data.has('/api/projects/p1'));
  assert.equal(await c.readCached('/api/projects/p2'), undefined);
  c.confirmCached('/api/projects/p1', 99);
  await new Promise((r) => setTimeout(r, 0));
  await c.flushCache();
  assert.equal(b.data.get('/api/projects/p1')?.at, 99);
});

test('past the cap the least recently used answers go', async () => {
  const b = c.memoryBackend();
  c.useBackend(b);
  const big = Math.floor(c.MAX_BYTES / 7) - 100;
  for (const k of ['a', 'b', 'c', 'd', 'f', 'g', 'h']) {
    c.writeCached(rec(k, big));
    await c.flushCache();
  }
  await c.readCached('a');
  c.writeCached(rec('e', big));
  await c.flushCache();
  assert.ok(c.cacheBytes() <= c.MAX_BYTES);
  assert.ok(b.data.has('a') && b.data.has('e'), 'the recently read and the new stay');
  assert.ok(!b.data.has('b'), 'the oldest goes');
});

test('a new format drops what an older build kept', async () => {
  const b = c.memoryBackend();
  await b.put(rec('/api/old'), { key: '/api/old', size: 10, used: 1 });
  mem.set('helm-cache-format', 'an older build');
  c.useBackend(b);
  assert.equal(await c.readCached('/api/old'), undefined);
  assert.equal(mem.get('helm-cache-format'), c.FORMAT);
});

test('sign-out clears the cache and the signed-in mark', async () => {
  const b = c.memoryBackend();
  c.useBackend(b);
  c.markSignedIn();
  c.writeCached(rec('/api/needs'));
  await c.flushCache();
  c.writeCached(rec('/api/inbox'));
  assert.ok(c.wasSignedIn());
  await c.clearCache();
  assert.equal(b.data.size, 0);
  assert.equal(await c.readCached('/api/inbox'), undefined, 'a write still waiting is dropped too');
  assert.ok(!c.wasSignedIn());
  assert.equal(c.cacheBytes(), 0);
});
