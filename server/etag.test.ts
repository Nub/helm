import './testenv.ts';
// Revalidation for the web app's device cache (etag.ts): an unchanged GET answer is a 304 with no body, a changed one
// comes whole with its new tag, and preview files are marked immutable. `node --test server/etag.test.ts`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';

const { config } = await import('./config.ts');
const { registerApi } = await import('./api.ts');
const db = await import('./db.ts');
const createProject = (p: { name: string; path: string; description: string }) =>
  db.run('INSERT INTO projects (id, name, path, description, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)', `p_${p.name.replace(/\W/g, '')}`, p.name, p.path, p.description, 'Build', 'auto', JSON.stringify({ root: 'director', roles: [], maxAgents: 1 }), db.now(), db.now());
const { immutableArtifact, matches } = await import('./etag.ts');

const app = Fastify();
registerApi(app);
await app.ready();
config.lanNoLogin = true;
const lan = { remoteAddress: '192.168.1.20', headers: { host: `localhost:${config.port}` } };
const get = (url: string, headers: Record<string, string> = {}) => app.inject({ method: 'GET', url, remoteAddress: lan.remoteAddress, headers: { ...lan.headers, 'accept-encoding': 'br, gzip', ...headers } });

test('an unchanged answer is a 304 with no body; a changed one comes whole with a new tag', async () => {
  createProject({ name: 'Etag one', path: '/tmp/etag-one', description: 'x'.repeat(3000) });
  const first = await get('/api/projects');
  assert.equal(first.statusCode, 200);
  const tag = String(first.headers.etag);
  assert.match(tag, /^"[\w-]+"$/);
  assert.equal(first.headers['content-encoding'], 'br');
  assert.equal(first.headers['cache-control'], 'private, no-cache');

  const same = await get('/api/projects', { 'if-none-match': tag });
  assert.equal(same.statusCode, 304);
  assert.equal(same.rawPayload.length, 0);
  assert.equal(same.headers['content-encoding'], undefined);
  assert.equal(same.headers.etag, tag);

  createProject({ name: 'Etag two', path: '/tmp/etag-two', description: '' });
  const changed = await get('/api/projects', { 'if-none-match': tag });
  assert.equal(changed.statusCode, 200);
  assert.notEqual(changed.headers.etag, tag);
  assert.ok(changed.rawPayload.length > 0);
});

test('only GET JSON answers are tagged', async () => {
  const post = await app.inject({ method: 'POST', url: '/api/login', remoteAddress: lan.remoteAddress, payload: { token: 'nope' } });
  assert.equal(post.headers.etag, undefined);
  const missing = await get('/api/tasks/nope');
  assert.notEqual(missing.statusCode, 304);
});

test('If-None-Match lists and weak tags; preview files are immutable, other artifacts not', () => {
  assert.ok(matches('W/"a", "b"', '"b"'));
  assert.ok(matches('*', '"x"'));
  assert.ok(!matches('"a"', '"b"'));
  assert.ok(immutableArtifact('/data/artifacts/pv_0a1b2c3d.png'));
  assert.ok(immutableArtifact('pv_0a1b2c3d-before.png'));
  assert.ok(!immutableArtifact('/data/artifacts/releases/p1/r1/app.zip'));
  assert.ok(!immutableArtifact('reports/p1/x.png'));
});
