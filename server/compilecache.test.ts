import { SCRATCH } from './testenv.ts';
// The shared compile cache (compilecache.ts): sccache's variables for a Rust project when sccache is on PATH, one
// cache and server socket per project, capped by its setting; nothing otherwise. The workspace runner (hostwork.ts)
// sets the same when it finds sccache on its own PATH. The Hosts page learns whether a host has it (hoststats.ts), and
// the Disk page lists the cache with its cap. `node --test server/compilecache.test.ts`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const db = await import('./db.ts');
const cc = await import('./compilecache.ts');
const hw = await import('./hostwork.ts');
const { parseUnixStats, unixScript } = await import('./hoststats.ts');
const { setSetting } = await import('./settings.ts');
const { projectUsage } = await import('./diskusage.ts');
const { DATA_DIR } = await import('./config.ts');

function project(name: string, rust: boolean) {
  const path = join(SCRATCH, 'src', name);
  mkdirSync(path, { recursive: true });
  if (rust) writeFileSync(join(path, 'Cargo.toml'), '[workspace]\n');
  const id = db.newId('pr');
  db.run('INSERT INTO projects (id, name, path, structure, created_at, updated_at) VALUES (?,?,?,?,?,?)', id, name, path, '{"root":"director","roles":[]}', db.now(), db.now());
  return db.get('SELECT * FROM projects WHERE id = ?', id)!;
}
/** A folder with a stand-in sccache in it. */
function fakeBin(name: string) {
  const bin = join(SCRATCH, name);
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'sccache'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(bin, 'sccache'), 0o755);
  return bin;
}

test('a Rust project with sccache on PATH: its own cache folder, server socket and cap', () => {
  const bin = fakeBin('bin-a');
  const p = project('Big Game', true);
  cc._resetFound();
  const env = cc.compileCacheEnv(p, bin);
  const root = join(DATA_DIR, 'compile-cache', 'big-game');
  assert.deepEqual(env, { RUSTC_WRAPPER: join(bin, 'sccache'), SCCACHE_DIR: join(root, 'sccache'), SCCACHE_CACHE_SIZE: `${cc.capGb(p.id)}G`, SCCACHE_SERVER_UDS: join(root, 'server.sock') });
  assert.ok(existsSync(env.SCCACHE_DIR), 'the cache folder is made');
  setSetting(p.id, 'compile_cache', false);
  assert.deepEqual(cc.compileCacheEnv(p, bin), {}, 'off');
});

test('nothing without sccache, or for a project that is not Rust', () => {
  cc._resetFound();
  assert.deepEqual(cc.compileCacheEnv(project('game2', true), join(SCRATCH, 'empty-bin')), {});
  assert.deepEqual(cc.compileCacheEnv(project('site', false), fakeBin('bin-b')), {});
  assert.equal(cc.compileCachePrompt(project('site2', false)), '');
});

test('a long cache path gets a port of its own instead of a socket', () => {
  const v = cc.sccacheVars('/bin/sccache', `/x/${'a'.repeat(120)}`, 20);
  assert.equal(v.SCCACHE_SERVER_UDS, undefined);
  assert.match(v.SCCACHE_SERVER_PORT, /^\d{5}$/);
});

test('the workspace runner sets sccache only when it finds it on its PATH', () => {
  const run = (bin: string, compile: { gb: number } | null) => {
    const ws = join(SCRATCH, `ws-${Math.random().toString(36).slice(2)}`);
    for (const d of ['src', 'home', 'tmp', '.helm']) mkdirSync(join(ws, d), { recursive: true });
    writeFileSync(join(ws, '.helm', 'setup.sh'), '');
    // The system folders the runner adds are fixed (an installed sccache lives in one on this machine), so the test
    // swaps them for a folder holding only bash: whether sccache is found is decided by `bin` alone.
    const script = hw.wrapperScript({ work_root: join(SCRATCH, 'root'), work_env: bin, platform: 'linux' }, 'game', [], compile);
    const sys = hw.runnerPath({ work_env: '', platform: 'linux' }).join(':');
    assert.ok(script.includes(sys), 'the wrapper puts the system folders on PATH');
    const tools = join(SCRATCH, 'only-bash');
    mkdirSync(tools, { recursive: true });
    if (!existsSync(join(tools, 'bash'))) symlinkSync(execFileSync('sh', ['-c', 'command -v bash'], { encoding: 'utf8' }).trim(), join(tools, 'bash'));
    writeFileSync(join(ws, '.helm', 'run'), script.replaceAll(sys, tools));
    chmodSync(join(ws, '.helm', 'run'), 0o755);
    return execFileSync(join(ws, '.helm', 'run'), ['echo "[$RUSTC_WRAPPER|$SCCACHE_DIR|$SCCACHE_CACHE_SIZE|$SCCACHE_SERVER_UDS]"'], { encoding: 'utf8' }).trim();
  };
  const bin = fakeBin('bin-c');
  const cr = join(SCRATCH, 'root', 'cache', 'game', 'compile');
  assert.equal(run(bin, { gb: 20 }), `[${bin}/sccache|${cr}/sccache|20G|${cr}/server.sock]`);
  assert.equal(run(join(SCRATCH, 'empty-bin'), { gb: 20 }), '[|||]', 'no sccache: plain builds');
  assert.equal(run(bin, null), '[|||]', 'the project does not use it');
  assert.match(hw.psWrapper({ work_root: '~/.helm-work', work_env: '', platform: 'windows' }, 'game', [], { gb: 10 }), /SCCACHE_CACHE_SIZE'\] = '10G'.*SCCACHE_SERVER_PORT/);
});

test('host stats say whether the runner finds sccache', () => {
  assert.equal(parseUnixStats('@os\nLinux\n@sccache\n/usr/bin/sccache\n').sccache, '/usr/bin/sccache');
  assert.equal(parseUnixStats('@os\nLinux\n@sccache\n').sccache, '');
  assert.equal(parseUnixStats('@os\nLinux\n').sccache, null);
  assert.match(unixScript('~/.helm-work', ['~/.cargo/bin', '/usr/bin']), /echo @sccache; \(PATH="\$HOME"\/'\.cargo\/bin':'\/usr\/bin'; command -v sccache/);
  const out = execFileSync('sh', ['-s'], { input: unixScript('~/.helm-work', [fakeBin('bin-d')]), encoding: 'utf8' });
  assert.equal(parseUnixStats(out).sccache, join(SCRATCH, 'bin-d', 'sccache'));
});

test('the Disk page lists the cache with its cap', async () => {
  const p = project('listed', true);
  mkdirSync(join(cc.localCacheRoot(p), 'sccache'), { recursive: true });
  const u = await projectUsage(p);
  const e = u.entries.find((x) => x.kind === 'cache')!;
  assert.equal(e.label, 'Compile cache on this machine');
  assert.match(e.note!, /capped at \d+ GB/);
  // Another host's, as last measured there.
  db.run("INSERT INTO hosts (id, name, ssh_target, created_at, updated_at) VALUES ('h1', 'zed', 'me@zed', ?, ?)", db.now(), db.now());
  db.run("INSERT INTO compile_caches (host_id, project_id, path, bytes, measured_at) VALUES ('h1', ?, '~/.helm-work/cache/listed/compile/sccache', 5000000000, ?)", p.id, db.now());
  const r = (await projectUsage(p)).entries.find((x) => x.label === 'Compile cache on zed')!;
  assert.equal(r.bytes, 5e9);
});

test('five projects: the caps add up to the total, running ones get the larger shares', () => {
  const ps = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id }) as any);
  const idle = cc.shares(ps, new Set(), 40);
  assert.equal([...idle.values()].reduce((a, b) => a + b, 0), 40, 'none running: split evenly');
  const two = cc.shares(ps, new Set(['a', 'b']), 40);
  assert.deepEqual([...two.values()], [17, 17, 2, 2, 2]);
  assert.equal([...two.values()].reduce((a, b) => a + b, 0), 40);
  assert.equal(cc.shares(ps, new Set(['a']), 40).get('a'), 32);
  assert.ok([...cc.shares(ps, new Set(['a']), 6).values()].every((v) => v >= 1), 'a small total keeps a minimum');
});

test('past the total cap an idle project is trimmed first, oldest files first, and a running one is never touched', async () => {
  const disk = await import('./disk.ts');
  assert.equal(disk.saveDiskSettings({ compileCacheGB: 4 }), null);
  const mk = (name: string) => {
    const p = project(name, true);
    const dir = join(cc.localCacheRoot(p), 'sccache');
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 4; i++) {
      const f = join(dir, `f${i}`);
      writeFileSync(f, Buffer.alloc(1_000_000));
      const t = new Date(Date.now() - (10 - i) * 3600_000);
      utimesSync(f, t, t);
    }
    return { p, dir };
  };
  const idle = mk('trim-idle');
  const busy = mk('trim-busy');
  db.run("INSERT INTO agents (id, project_id, parent_id, role_id, name, model, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)", db.newId('ag'), busy.p.id, 'x', 'builder', 'Builder', 'm', 'working', db.now(), db.now());
  assert.deepEqual(cc.activeProjectIds().has(busy.p.id), true);
  const before = readdirSync(busy.dir).length;
  const removed = cc.trimFolder(idle.dir, 1_500_000);
  assert.equal(removed, 3_000_000, 'oldest three go');
  assert.deepEqual(readdirSync(idle.dir), ['f3'], 'the newest stays');
  assert.equal(cc.trimFolder('/tmp', 0), 0, 'nothing outside the compile-cache folder');
  cc.trimIdle();
  assert.equal(readdirSync(busy.dir).length, before, 'a project with a builder running is not touched');
  assert.equal(disk.saveDiskSettings({ compileCacheGB: 40 }), null);
});
