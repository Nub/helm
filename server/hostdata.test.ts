import { SCRATCH } from './testenv.ts';
// Host transfers (hostdata.ts, hostdataweb.ts, hostdataxfer.ts): a "remote" host whose commands run in bash on this
// machine (the same scripts SSH would carry), and the web service's /hostdata/ endpoints on a loopback port, so curl,
// git and the HTTP path are real. The run over real SSH and on real hosts is server/checks/hostdata-real.ts.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes, createHash } from 'node:crypto';
import { join } from 'node:path';
import Fastify from 'fastify';

const { run, get, now, advanceClock } = await import('./db.ts');
const hw = await import('./hostwork.ts');
const hd = await import('./hostdata.ts');
const xfer = await import('./hostdataxfer.ts');
const { registerHostData } = await import('./hostdataweb.ts');

const app = Fastify({ logger: false });
registerHostData(app);
await app.listen({ port: 0, host: '127.0.0.1' });
const port = (app.server.address() as any).port;
const base = `http://127.0.0.1:${port}`;
after(() => app.close());

// The host's commands run here, as they would after SSH.
const local = hw.sshTransport();
const scripts: string[] = [];
hw.setTransport((h, s, i, o) => {
  scripts.push(s);
  return local({ ...h, is_local: 1 }, s, i, o);
});

const repo = join(SCRATCH, 'repo');
mkdirSync(repo);
const git = (...a: string[]) => execFileSync('git', ['-C', repo, ...a], { env: { ...process.env, GIT_AUTHOR_NAME: 'C', GIT_AUTHOR_EMAIL: 'c@example.com', GIT_COMMITTER_NAME: 'C', GIT_COMMITTER_EMAIL: 'c@example.com' } }).toString().trim();
git('init', '-q');
writeFileSync(join(repo, 'big.bin'), randomBytes(300_000));
writeFileSync(join(repo, 'hello.txt'), 'one\n');
git('add', '.');
git('commit', '-qm', 'one');
const first = git('rev-parse', 'HEAD');
writeFileSync(join(repo, 'hello.txt'), 'two\n');
git('commit', '-qam', 'two');
const second = git('rev-parse', 'HEAD');
run('INSERT INTO projects (id, name, path, structure, created_at, updated_at) VALUES (?,?,?,?,?,?)', 'pr_hd', 'Game', repo, '{"root":"director","roles":[]}', now(), now());
const project = get("SELECT * FROM projects WHERE id = 'pr_hd'")!;
const root = join(SCRATCH, 'hostroot', '.helm-work');
run("INSERT INTO hosts (id, name, ssh_target, created_at, updated_at, work_root, helm_url) VALUES ('host_hd', 'box', 'box.example', ?, ?, ?, ?)", now(), now(), root, base);
const host = () => get("SELECT * FROM hosts WHERE id = 'host_hd'")!;

const make = async (commit: string, job = 'build') => {
  const r = await hw.createWorkspace({ host: host(), project, job, commit, fresh: true });
  assert.ok('workspace' in r, JSON.stringify(r));
  return get('SELECT * FROM host_workspaces WHERE id = ?', (r as any).workspace.id)!;
};
const fetchStatus = async (path: string, init?: RequestInit) => (await fetch(`${base}${path}`, init)).status;

test('code goes over HTTP: a full bundle into the mirror first, then only the new commits', async () => {
  const w1 = await make(first);
  assert.equal(w1.transfer, 'http', w1.transfer_note);
  assert.equal(readFileSync(join(w1.path, 'src', 'hello.txt'), 'utf8'), 'one\n');
  assert.ok(existsSync(join(root, 'mirror', 'game.git')), 'the mirror is made under the root');
  assert.ok(Number(w1.send_bytes) > 250_000, `the first bundle carries everything (${w1.send_bytes})`);
  assert.ok(Number(host().link_bps) > 0, 'the link was measured');
  const w2 = await make(second);
  assert.equal(w2.transfer, 'http', w2.transfer_note);
  assert.equal(readFileSync(join(w2.path, 'src', 'hello.txt'), 'utf8'), 'two\n');
  assert.ok(Number(w2.send_bytes) < 5_000, `the second bundle is incremental (${w2.send_bytes} bytes)`);
  const inc = join(hd.bundleDir(project.id), `${first}-${second}.bundle`);
  assert.match(execFileSync('git', ['bundle', 'verify', inc], { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] }).toString() + execFileSync('git', ['bundle', 'list-heads', inc]).toString(), /refs\/helm\/c/);
  assert.equal(get("SELECT commit_sha FROM host_mirrors WHERE host_id = 'host_hd'")!.commit_sha, second);
  // The same commit again: nothing to download, the mirror has it.
  const w3 = await make(second);
  assert.equal(w3.send_bytes, 0);
  for (const w of [w1, w2, w3]) await hw.endWorkspace(w.id, true);
});

test("a key opens only its own job's data, and stops when the job ends or expires", async () => {
  const a = await make(second, 'a');
  const b = await make(first, 'b');
  const ka = hd.keyFor(a);
  const kb = hd.keyFor(b);
  assert.equal(await fetchStatus(`/hostdata/${ka}/probe?mb=0`), 200);
  // A forged mac, another job's id with this job's mac, an unknown key: all 404.
  const [ida, maca] = ka.split('.');
  const [idb] = kb.split('.');
  assert.equal(await fetchStatus(`/hostdata/${ida}.${'x'.repeat(32)}/probe`), 404);
  assert.equal(await fetchStatus(`/hostdata/${idb}.${maca}/bundle`), 404);
  assert.equal(await fetchStatus('/hostdata/nonsense/bundle'), 404);
  // An upload path the job did not declare is refused.
  assert.equal(await fetchStatus(`/hostdata/${kb}/out/out/x.txt?offset=0`, { method: 'PUT', body: 'x' }), 404);
  // Ended with its job: refused.
  await hw.endWorkspace(a.id, true);
  assert.equal(await fetchStatus(`/hostdata/${ka}/probe?mb=0`), 404);
  // Expired: refused, though the job still runs.
  assert.equal(await fetchStatus(`/hostdata/${kb}/probe?mb=0`), 200);
  advanceClock(hd.KEY_MAX_MS + 1000);
  assert.equal(await fetchStatus(`/hostdata/${kb}/probe?mb=0`), 404);
  advanceClock(-(hd.KEY_MAX_MS + 1000));
  await hw.endWorkspace(b.id, false);
});

test('the bundle answers byte ranges, so curl resumes', async () => {
  const w = await make(first, 'range');
  run("UPDATE host_keys SET bundle = ? WHERE workspace_id = ?", join(hd.bundleDir(project.id), `full-${first}.bundle`), w.id);
  const k = hd.keyFor(w);
  const whole = Buffer.from(await (await fetch(`${base}/hostdata/${k}/bundle`)).arrayBuffer());
  const r = await fetch(`${base}/hostdata/${k}/bundle`, { headers: { range: 'bytes=100-' } });
  assert.equal(r.status, 206);
  assert.equal(r.headers.get('content-range'), `bytes 100-${whole.length - 1}/${whole.length}`);
  assert.deepEqual(Buffer.from(await r.arrayBuffer()), whole.subarray(100));
  await hw.endWorkspace(w.id, true);
});

test('outputs come back in parallel parts, reassembled and checked by hash; unchanged ones are not sent again', async () => {
  xfer.setChunk(128 * 1024);
  const w = await make(second, 'out');
  const big = randomBytes(450_000);
  mkdirSync(join(w.path, 'out', 'deep'), { recursive: true });
  writeFileSync(join(w.path, 'out', 'big.bin'), big);
  writeFileSync(join(w.path, 'out', 'deep', 'small file.txt'), 'small');
  writeFileSync(join(w.path, 'out', 'empty'), '');
  scripts.length = 0;
  const res = await hw.endWorkspace(w.id, true, ['out']);
  assert.ok(!('error' in res), JSON.stringify(res));
  const dir = (res as any).results;
  assert.equal(createHash('sha256').update(readFileSync(join(dir, 'out', 'big.bin'))).digest('hex'), createHash('sha256').update(big).digest('hex'));
  assert.equal(readFileSync(join(dir, 'out', 'deep', 'small file.txt'), 'utf8'), 'small');
  assert.equal(readFileSync(join(dir, 'out', 'empty'), 'utf8'), '');
  const up = scripts.find((s) => s.includes('--parallel'))!;
  assert.match(up, /dd if='out\/big\.bin' of=\.helm\/parts\/\d bs=65536 skip=2 count=2/, 'the big file goes in parts at their offsets');
  assert.match(up, /limit-rate = \d+/, 'capped');
  const row = get('SELECT * FROM host_workspaces WHERE id = ?', w.id)!;
  assert.ok(Number(row.fetch_bytes) >= 450_000);
  // The next run's identical big file is copied from the last results, only the changed one crosses.
  const w2 = await make(second, 'out');
  mkdirSync(join(w2.path, 'out'), { recursive: true });
  writeFileSync(join(w2.path, 'out', 'big.bin'), big);
  writeFileSync(join(w2.path, 'out', 'new.txt'), 'new');
  const res2 = await hw.endWorkspace(w2.id, true, ['out']);
  assert.ok(!('error' in res2), JSON.stringify(res2));
  assert.equal(get('SELECT fetch_bytes FROM host_workspaces WHERE id = ?', w2.id)!.fetch_bytes, 3);
  assert.equal(readFileSync(join((res2 as any).results, 'out', 'big.bin')).length, 450_000);
  xfer.setChunk(32 << 20);
});

test('a part that arrives wrong is refused at its offset and length', async () => {
  const w = await make(second, 'parts');
  xfer.setChunk(128 * 1024);
  const k = hd.keyFor(w);
  const kid = hd.keyId(k)!;
  mkdirSync(hd.stageDir(kid), { recursive: true });
  writeFileSync(join(hd.stageDir(kid), '0'), Buffer.alloc(200_000));
  run('INSERT INTO host_uploads (key_id, n, path, size, sha, chunk) VALUES (?,?,?,?,?,?)', kid, 0, 'out/a b.bin', 200_000, 'x', 128 * 1024);
  const put = (off: number, body: Buffer) => fetchStatus(`/hostdata/${k}/out/out/a%20b.bin?offset=${off}`, { method: 'PUT', body: new Uint8Array(body), headers: { 'content-type': 'application/octet-stream' } });
  assert.equal(await put(1000, Buffer.alloc(10)), 400, 'not on a chunk boundary');
  assert.equal(await put(0, Buffer.alloc(10)), 400, 'not the part length');
  assert.equal(await put(131072, Buffer.alloc(200_000 - 131072)), 204);
  assert.equal(get('SELECT COUNT(*) AS c FROM host_upload_parts WHERE key_id = ?', kid)!.c, 1);
  xfer.setChunk(32 << 20);
  await hw.endWorkspace(w.id, false);
});

test("when the host cannot reach Helm's address, code and outputs go over SSH and the job says why", async () => {
  run("UPDATE hosts SET helm_url = 'http://127.0.0.1:1' WHERE id = 'host_hd'");
  const w = await make(second, 'fallback');
  assert.equal(w.transfer, 'ssh');
  assert.match(w.transfer_note, /not reachable at http:\/\/127\.0\.0\.1:1/);
  assert.equal(readFileSync(join(w.path, 'src', 'hello.txt'), 'utf8'), 'two\n');
  assert.ok(Number(w.send_bytes) > 250_000, 'the tar was counted');
  mkdirSync(join(w.path, 'out'), { recursive: true });
  writeFileSync(join(w.path, 'out', 'r.txt'), 'result');
  const res = await hw.endWorkspace(w.id, true, ['out/r.txt']);
  assert.ok(!('error' in res), JSON.stringify(res));
  assert.match((res as any).note, /over SSH: Helm is not reachable/);
  assert.equal(readFileSync(join((res as any).results, 'out', 'r.txt'), 'utf8'), 'result');
  run("UPDATE hosts SET helm_url = ? WHERE id = 'host_hd'", base);
});

test('a link among the outputs is refused, as with the tar', async () => {
  const w = await make(second, 'link');
  mkdirSync(join(w.path, 'out'), { recursive: true });
  execFileSync('ln', ['-s', '/etc/passwd', join(w.path, 'out', 'escape')]);
  const res = await hw.endWorkspace(w.id, true, ['out']);
  assert.match((res as any).error, /escape is a link/);
});

test('Git LFS files arrive as their content (the bundle has only pointers), the missing ones stay pointers', async () => {
  const content = randomBytes(70_000);
  const oid = createHash('sha256').update(content).digest('hex');
  const store = join(repo, '.git', 'lfs', 'objects', oid.slice(0, 2), oid.slice(2, 4));
  mkdirSync(store, { recursive: true });
  writeFileSync(join(store, oid), content);
  const pointer = (o: string, n: number) => `version https://git-lfs.github.com/spec/v1\noid sha256:${o}\nsize ${n}\n`;
  mkdirSync(join(repo, 'art'), { recursive: true });
  writeFileSync(join(repo, 'art', 'model one.glb'), pointer(oid, content.length));
  writeFileSync(join(repo, 'art', 'absent.glb'), pointer('c'.repeat(64), 10));
  git('add', '.');
  git('commit', '-qm', 'lfs');
  const third = git('rev-parse', 'HEAD');
  assert.equal((await xfer.lfsFiles(repo, third)).length, 2);
  const w = await make(third, 'lfs');
  assert.equal(w.transfer, 'http');
  assert.deepEqual(readFileSync(join(w.path, 'src', 'art', 'model one.glb')), content);
  assert.match(readFileSync(join(w.path, 'src', 'art', 'absent.glb'), 'utf8'), /^version https/);
  assert.match(w.transfer_note, /1 Git LFS file not on Helm/);
  assert.ok(Number(w.send_bytes) >= 70_000, 'the object was counted');
  assert.ok(existsSync(join(root, 'mirror', 'game.lfs', oid)), 'kept in the host store');
  // The next job finds it in the host's store: nothing downloaded.
  const w2 = await make(third, 'lfs');
  assert.ok(Number(w2.send_bytes) < 1000, String(w2.send_bytes));
  assert.deepEqual(readFileSync(join(w2.path, 'src', 'art', 'model one.glb')), content);
  // Only the job's own objects are served.
  const k = hd.keyFor(w2);
  assert.equal(await fetchStatus(`/hostdata/${k}/lfs/${oid}`), 200);
  assert.equal(await fetchStatus(`/hostdata/${k}/lfs/${'d'.repeat(64)}`), 404);
  for (const x of [w, w2]) await hw.endWorkspace(x.id, true);
});

test('Helm addresses, outputs paths and the rate cap', () => {
  for (const ok of ['', 'http://192.168.1.10:8080', 'https://helm.example.com', 'https://helm.example.com/x/']) assert.equal(hd.helmUrlError(ok), null, ok);
  for (const bad of ['ftp://x', "http://x';rm", 'http://x y', 'http://x/$(id)']) assert.ok(hd.helmUrlError(bad), bad);
  for (const ok of ['out/a.txt', 'src/target/app', 'out/a b']) assert.equal(xfer.outPathOk(ok), true, ok);
  for (const bad of ['/etc/x', 'out/../x', 'out//x', 'out/a\\b', 'out/\n', '']) assert.equal(xfer.outPathOk(bad), false, JSON.stringify(bad));
  assert.equal(xfer.rateFor(100_000_000, 60, 4), 15_000_000);
  assert.equal(xfer.rateFor(100_000_000, 60), 60_000_000);
  assert.equal(xfer.rateFor(100_000_000, 100, 4), 0);
  assert.equal(xfer.rateFor(null, 60), 0);
});
