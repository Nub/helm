import { SCRATCH } from './testenv.ts';
// Hosted sites (sites.ts, sitesweb.ts): a published folder is served with the right types only to a signed-in or LAN
// client, runs sandboxed so its code cannot use the user's session on /api, refuses what must not be published, and
// keeps only its last versions. `node --test server/sites.test.ts`.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';

const db = await import('./db.ts');
const { config } = await import('./config.ts');
const { registerApi } = await import('./api.ts');
const { registerSites, keyOk, siteKey, SANDBOX } = await import('./sitesweb.ts');
const sites = await import('./sites.ts');
const { setSetting } = await import('./settings.ts');
const { TOOL_CATEGORIES } = await import('./projectmode.ts');
const { projectUsage } = await import('./diskusage.ts');

const app = Fastify();
registerApi(app);
registerSites(app);
await app.ready();
const login = await app.inject({ method: 'POST', url: '/api/login', payload: { token: config.token } });
const cookie = String(login.headers['set-cookie']).split(';')[0];

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** A project whose folder is outside Helm's data (sites refuse that), with a built site in dist/. */
function setup() {
  const path = mkdtempSync(join(tmpdir(), 'helm-sites-'));
  dirs.push(path);
  const pid = db.newId('pr');
  db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', pid, 'Game', path, 'Build', 'auto', '{}', db.now(), db.now());
  const dist = join(path, 'dist');
  mkdirSync(join(dist, 'pkg'), { recursive: true });
  writeFileSync(join(dist, 'index.html'), '<!doctype html><script type="module" src="./main.js"></script>');
  writeFileSync(join(dist, 'main.js'), "import init from './pkg/game.mjs'; init();");
  writeFileSync(join(dist, 'pkg', 'game.mjs'), "export default async () => WebAssembly.instantiateStreaming(fetch('./pkg/game_bg.wasm'));");
  writeFileSync(join(dist, 'pkg', 'game_bg.wasm'), Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));
  const project = db.get('SELECT * FROM projects WHERE id = ?', pid)!;
  return { pid, path, dist, project };
}

/** Follows the signed-in address to the keyed one, as the browser does. */
async function open(path: string, headers: Record<string, string> = { cookie }) {
  const r = await app.inject({ method: 'GET', url: path, headers });
  return r;
}

test('a published folder is served with the right types, only to a signed-in client', async () => {
  const { pid, project } = setup();
  const res = await sites.publishSite(project, null, { name: 'game', folder: 'dist' });
  assert.ok(!('error' in res), JSON.stringify(res));
  assert.equal(res.version, 1);
  assert.equal(res.url, `/sites/${pid}/game/1/`);
  assert.equal(res.files, 4);
  // The preview: kind site, opening the version.
  const pv = db.get('SELECT * FROM previews WHERE id = ?', res.previewId)!;
  assert.equal(pv.kind, 'site');
  assert.equal(JSON.parse(pv.content).url, res.url);

  // Not signed in: refused, at both the latest and the numbered address.
  for (const url of [`/sites/${pid}/game/`, res.url, `${res.url}main.js`]) assert.equal((await open(url, {})).statusCode, 401, url);

  // Signed in: a redirect to the keyed address of the version; the latest is version 1.
  const latest = await open(`/sites/${pid}/game/`);
  assert.equal(latest.statusCode, 302);
  const loc = String(latest.headers.location);
  assert.match(loc, new RegExp(`^/site-files/[0-9a-z]+\\.[A-Za-z0-9_-]{32}/${pid}/game/1/$`));
  assert.equal(latest.headers['referrer-policy'], 'no-referrer');
  const base = loc;
  const types: Record<string, string> = { '': 'text/html; charset=utf-8', 'main.js': 'text/javascript; charset=utf-8', 'pkg/game.mjs': 'text/javascript; charset=utf-8', 'pkg/game_bg.wasm': 'application/wasm' };
  for (const [rel, type] of Object.entries(types)) {
    const r = await app.inject({ method: 'GET', url: base + rel });
    assert.equal(r.statusCode, 200, rel);
    assert.equal(r.headers['content-type'], type, rel);
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
    // Module scripts and fetch() from the sandboxed page are CORS requests from origin "null".
    assert.equal(r.headers['access-control-allow-origin'], '*');
  }
  assert.deepEqual((await app.inject({ method: 'GET', url: base + 'pkg/game_bg.wasm' })).rawPayload, Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));
  // A sub-path through the signed-in address keeps it.
  assert.equal(String((await open(`${res.url}pkg/game.mjs?x=1`)).headers.location), `${base}pkg/game.mjs?x=1`);
  // A folder without its slash gets one; missing files and dot segments are 404.
  assert.equal(String((await app.inject({ method: 'GET', url: base + 'pkg' })).headers.location), `${base}pkg/`);
  assert.equal((await app.inject({ method: 'GET', url: base + 'nope.js' })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: base + '%2e%2e/%2e%2e/1/index.html' })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: base + '..%2f..%2findex.html' })).statusCode, 404);
});

test('the key opens one version, unaltered, until it expires', async () => {
  const { pid, project } = setup();
  await sites.publishSite(project, null, { name: 'game', folder: 'dist' });
  await sites.publishSite(project, null, { name: 'game', folder: 'dist' });
  const key = siteKey(pid, 'game', 1);
  assert.equal((await app.inject({ method: 'GET', url: `/site-files/${key}/${pid}/game/1/` })).statusCode, 200);
  // Another version, another site or project, a changed key: the same 404 as anything unknown.
  assert.equal((await app.inject({ method: 'GET', url: `/site-files/${key}/${pid}/game/2/` })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: `/site-files/${key}/${pid}/other/1/` })).statusCode, 404);
  const [exp, mac] = key.split('.');
  const flipped = `${exp}.${mac[0] === 'A' ? 'B' : 'A'}${mac.slice(1)}`;
  assert.equal((await app.inject({ method: 'GET', url: `/site-files/${flipped}/${pid}/game/1/` })).statusCode, 404);
  const later = `${(parseInt(exp, 36) + 3600_000).toString(36)}.${mac}`;
  assert.equal((await app.inject({ method: 'GET', url: `/site-files/${later}/${pid}/game/1/` })).statusCode, 404, 'a longer expiry needs a new MAC');
  // Expiry: between KEY_HOURS - 6 and KEY_HOURS from when it was made.
  const t = Date.now();
  assert.ok(keyOk(siteKey(pid, 'game', 1, t), pid, 'game', 1, t + 6 * 3600_000 - 1));
  assert.ok(!keyOk(siteKey(pid, 'game', 1, t), pid, 'game', 1, t + 12 * 3600_000 + 1));
});

test('the local network without a cookie opens a site; a site page cannot use the session on /api', async () => {
  const { pid, project } = setup();
  await sites.publishSite(project, null, { name: 'game', folder: 'dist' });
  const host = `localhost:${config.port}`;
  const was = config.lanNoLogin;
  (config as any).lanNoLogin = true;
  try {
    // The user's browser on the LAN, opening the site from Helm's page (a same-origin navigation).
    const nav = await open(`/sites/${pid}/game/`, { host, 'sec-fetch-site': 'same-origin', 'sec-fetch-dest': 'iframe' });
    assert.equal(nav.statusCode, 302);
    const page = await app.inject({ method: 'GET', url: String(nav.headers.location), headers: { host, 'sec-fetch-site': 'same-origin' } });
    assert.equal(page.statusCode, 200);

    // The page runs sandboxed without allow-same-origin: an opaque origin, never Helm's.
    const csp = String(page.headers['content-security-policy']);
    assert.match(csp, /^sandbox /);
    assert.doesNotMatch(csp, /allow-same-origin|allow-top-navigation|allow-popups-to-escape-sandbox/);
    assert.match(csp, /frame-ancestors 'self'/);
    // The preview's iframe uses the same sandbox (web/src/siteviewer.tsx).
    const web = readFileSync(new URL('../web/src/siteviewer.tsx', import.meta.url), 'utf8');
    assert.ok(web.includes(`SITE_SANDBOX = '${SANDBOX}'`), 'the iframe sandbox matches the served one');
    assert.doesNotMatch(SANDBOX, /allow-same-origin/);

    // What its script's requests to /api look like from that opaque origin, on the LAN: fetch/XHR carry Origin: null,
    // forms POST with Origin: null, img/script tags say Sec-Fetch-Site: cross-site. All refused.
    for (const [method, headers] of [
      ['GET', { host, origin: 'null', 'sec-fetch-site': 'cross-site' }],
      ['POST', { host, origin: 'null', 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' }],
      ['GET', { host, 'sec-fetch-site': 'cross-site' }],
    ] as const) {
      const r = await app.inject({ method, url: `/api/projects/${pid}/state`, headers, ...(method === 'POST' ? { payload: '{}' } : {}) });
      assert.equal(r.statusCode, 401, `${method} ${JSON.stringify(headers)}`);
    }
    // Opening another site version's address from the page (a cross-site subrequest) is refused too.
    assert.equal((await open(`/sites/${pid}/game/`, { host, origin: 'null', 'sec-fetch-site': 'cross-site' })).statusCode, 401);
    // Helm's own page still works on the LAN (the check above is not just refusing everything).
    assert.equal((await app.inject({ method: 'GET', url: '/api/projects', headers: { host, 'sec-fetch-site': 'same-origin' } })).statusCode, 200);
  } finally {
    (config as any).lanNoLogin = was;
  }
  // With the passphrase: the cookie is SameSite=Lax, so browsers leave it off the page's cross-site subrequests, and
  // /api never answers with CORS headers, so even a response the page could provoke is unreadable to it.
  assert.match(String(login.headers['set-cookie']), /SameSite=Lax/);
  assert.match(String(login.headers['set-cookie']), /HttpOnly/);
  const api = await app.inject({ method: 'GET', url: '/api/projects', headers: { cookie, origin: 'null' } });
  assert.equal(api.headers['access-control-allow-origin'], undefined);
});

test('refused: symlinks out of the folder, secrets, over the size cap, no index.html, outside the project', async () => {
  const { pid, path, dist, project } = setup();
  const outside = mkdtempSync(join(tmpdir(), 'helm-sites-out-'));
  dirs.push(outside);
  writeFileSync(join(outside, 'passwd'), 'root');
  symlinkSync(join(outside, 'passwd'), join(dist, 'leak.txt'));
  let r = await sites.publishSite(project, null, { name: 'game', folder: dist });
  assert.match((r as any).error, /leak\.txt is a symlink to .*outside the folder/);
  rmSync(join(dist, 'leak.txt'));
  // A symlink to a file inside the folder is copied as that file.
  symlinkSync(join(dist, 'main.js'), join(dist, 'alias.js'));
  r = await sites.publishSite(project, null, { name: 'game', folder: dist });
  assert.ok(!('error' in r), JSON.stringify(r));
  assert.equal(readFileSync(join(sites.versionDir(pid, 'game', 1), 'alias.js'), 'utf8'), readFileSync(join(dist, 'main.js'), 'utf8'));
  rmSync(join(dist, 'alias.js'));

  writeFileSync(join(dist, '.env'), 'X=1');
  assert.match(((await sites.publishSite(project, null, { name: 'game', folder: dist })) as any).error, /\.env looks like credentials/);
  rmSync(join(dist, '.env'));
  writeFileSync(join(dist, 'config.js'), 'const k = "sk-ant-abcdefghijklmnopqrstuvwxyz0123";');
  assert.match(((await sites.publishSite(project, null, { name: 'game', folder: dist })) as any).error, /config\.js contains what looks like/);
  rmSync(join(dist, 'config.js'));

  setSetting(pid, 'site_max_mb', '50');
  writeFileSync(join(dist, 'big.bin'), '');
  truncateSync(join(dist, 'big.bin'), 51 * 1048576);
  assert.match(((await sites.publishSite(project, null, { name: 'game', folder: dist })) as any).error, /over the site size cap \(50 MB/);
  rmSync(join(dist, 'big.bin'));

  rmSync(join(dist, 'index.html'));
  assert.match(((await sites.publishSite(project, null, { name: 'game', folder: dist })) as any).error, /no index\.html/);
  assert.match(((await sites.publishSite(project, null, { name: 'game', folder: outside })) as any).error, /outside the project's folder/);
  assert.match(((await sites.publishSite(project, null, { name: 'game', folder: SCRATCH })) as any).error, /Helm's data folder|outside the project/);
  assert.match(((await sites.publishSite(project, null, { name: 'Bad Name', folder: dist })) as any).error, /lower-case/);
  // Refusals left nothing behind: only version 1 exists.
  assert.equal(db.get('SELECT COUNT(*) AS n FROM site_versions WHERE project_id = ?', pid)!.n, 1);
  assert.ok(!existsSync(join(sites.SITES_DIR, pid, 'game', '2')));
  void path;
});

test('old versions are removed past the last five and past the keep time; the newest stays', async () => {
  const { pid, project } = setup();
  const task = db.newId('task');
  db.run("INSERT INTO tasks (id, project_id, title, state, kind, tier, created_at, updated_at) VALUES (?, ?, 'T', 'active', 'task', 'routine', ?, ?)", task, pid, db.now(), db.now());
  let last: any;
  for (let i = 0; i < 7; i++) last = await sites.publishSite(project, null, { name: 'game', folder: 'dist', task_id: task });
  assert.equal(last.version, 7);
  const kept = db.all('SELECT version FROM site_versions WHERE project_id = ? AND removed_at IS NULL ORDER BY version', pid).map((r) => r.version);
  assert.deepEqual(kept, [3, 4, 5, 6, 7]);
  assert.ok(!existsSync(sites.versionDir(pid, 'game', 1)) && !existsSync(sites.versionDir(pid, 'game', 2)));
  assert.ok(existsSync(sites.versionDir(pid, 'game', 3)));
  // Every publish was one more version of the same preview.
  assert.equal(db.get('SELECT version FROM previews WHERE id = ?', last.previewId)!.version, 7);
  // A removed version's address says so.
  const gone = await open(`/sites/${pid}/game/1/`);
  assert.equal(gone.statusCode, 410);

  // Past the keep time (30 days by default): removed, except the newest even when it is that old too.
  db.run('UPDATE site_versions SET created_at = ? WHERE project_id = ?', db.now() - 31 * 86_400_000, pid);
  assert.equal(sites.pruneSites(), 4);
  assert.deepEqual(db.all('SELECT version FROM site_versions WHERE project_id = ? AND removed_at IS NULL', pid).map((r) => r.version), [7]);
  assert.equal((await open(`/sites/${pid}/game/`)).statusCode, 302);

  // The Disk page counts what is kept.
  const usage = await projectUsage(project);
  const site = usage.entries.find((e) => e.kind === 'site')!;
  assert.equal(site.label, 'Site game (1 version)');
  assert.equal(site.bytes, db.get("SELECT bytes FROM site_versions WHERE project_id = ? AND version = 7", pid)!.bytes);
});

test('publish_site has a tool category', () => {
  assert.equal(TOOL_CATEGORIES.publish_site, 'record');
});
