import { SCRATCH } from '../testenv.ts';
// Host transfers (hostdataxfer.ts) on a real host, over real SSH and the real network, on scratch data. Three jobs of
// a real repository, each producing a 64 MB output and a small one:
//   1. HTTP, a fresh mirror: the whole history as one bundle;
//   2. HTTP, the next commit: an incremental bundle;
//   3. the SSH fallback (Helm's address made unreachable): today's git archive tar;
// then a stuck transfer (stall and timeout) that must fail in time and leave no process on the host.
// Prints each job's transfer, time and bytes each way, and RESULT <json>.
//
//   node server/checks/hostdata-real.ts <user@host|loopback> <linux|macos|windows> [repo] [port]
//
// `loopback` runs a throwaway sshd on 127.0.0.1 (a real Linux host over real SSH). The web side listens on 0.0.0.0:port
// (default 9000, open in the host's firewall); hosts reach it at this machine's LAN address. Everything the check
// makes on the host is under ~/.helm-xfer-check, removed at the start and the end.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import Fastify from 'fastify';

const [target = 'loopback', platform = 'linux', repoArg, portArg] = process.argv.slice(2);
const repo = repoArg || process.cwd();
const webPort = Number(portArg || 9000);
const { now, run, get } = await import('../db.ts');
const hw = await import('../hostwork.ts');
const hd = await import('../hostdata.ts');
const { registerHostData } = await import('../hostdataweb.ts');
const xfer = await import('../hostdataxfer.ts');

let sshTarget = target;
let sshExtra: string[] = [];
if (target === 'loopback') {
  const dir = join(SCRATCH, 'ssh');
  mkdirSync(dir, { recursive: true });
  const port: number = await new Promise((done) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as any).port;
      s.close(() => done(p));
    });
  });
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(dir, 'hostkey')]);
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(dir, 'clientkey')]);
  writeFileSync(join(dir, 'authorized_keys'), readFileSync(join(dir, 'clientkey.pub')));
  writeFileSync(join(dir, 'sshd_config'), [`Port ${port}`, 'ListenAddress 127.0.0.1', `HostKey ${join(dir, 'hostkey')}`, `AuthorizedKeysFile ${join(dir, 'authorized_keys')}`, `PidFile ${join(dir, 'sshd.pid')}`, 'StrictModes no', 'UsePAM no', 'PasswordAuthentication no', 'KbdInteractiveAuthentication no'].join('\n') + '\n');
  const user = execFileSync('id', ['-un']).toString().trim();
  const cfg = join(dir, 'ssh_config');
  writeFileSync(cfg, ['Host xfercheck', '  HostName 127.0.0.1', `  Port ${port}`, `  User ${user}`, `  IdentityFile ${join(dir, 'clientkey')}`, '  IdentitiesOnly yes', `  UserKnownHostsFile ${join(dir, 'known_hosts')}`, '  StrictHostKeyChecking no', '  LogLevel ERROR'].join('\n') + '\n');
  const sshdPath = existsSync('/run/current-system/sw/bin/sshd') ? '/run/current-system/sw/bin/sshd' : execFileSync('bash', ['-c', 'command -v sshd']).toString().trim();
  const sshd = spawn(sshdPath, ['-D', '-f', join(dir, 'sshd_config'), '-E', join(dir, 'sshd.log')], { stdio: 'ignore' });
  process.on('exit', () => sshd.kill());
  for (let i = 0; i < 50; i++) {
    try {
      execFileSync('ssh', ['-F', cfg, '-o', 'BatchMode=yes', 'xfercheck', 'true'], { stdio: 'ignore' });
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  sshTarget = 'xfercheck';
  sshExtra = ['-F', cfg];
}
hw.setTransport(hw.sshTransport(sshExtra));

const app = Fastify({ logger: false });
registerHostData(app);
await app.listen({ port: webPort, host: '0.0.0.0' });
const url = `http://${hd.lanAddress()}:${webPort}`;

const git = (...a: string[]) => execFileSync('git', ['-C', repo, ...a]).toString().trim();
const head = git('rev-parse', 'HEAD');
const prev = git('rev-parse', 'HEAD~1');
run('INSERT INTO projects (id, name, path, structure, created_at, updated_at) VALUES (?,?,?,?,?,?)', 'pr_x', 'xfer', repo, '{"root":"director","roles":[]}', now(), now());
const project = get("SELECT * FROM projects WHERE id = 'pr_x'")!;
const root = '~/.helm-xfer-check';
run("INSERT INTO hosts (id, name, ssh_target, platform, created_at, updated_at, work_root, helm_url) VALUES ('host_x', 'real', ?, ?, ?, ?, ?, ?)", sshTarget, platform, now(), now(), root, url);
const host = () => get("SELECT * FROM hosts WHERE id = 'host_x'")!;
const windows = platform === 'windows';
const wipe = () => hw.transport(host(), windows ? "$p = Join-Path $HOME '.helm-xfer-check'; if (Test-Path $p) { Remove-Item -Recurse -Force $p }" : 'rm -rf "$HOME/.helm-xfer-check"');
await wipe();

const MB64 = 64 << 20;
const results: Record<string, unknown>[] = [];
async function job(label: string, commit: string, viaSsh: boolean) {
  run('UPDATE hosts SET helm_url = ? WHERE id = ?', viaSsh ? 'http://127.0.0.1:1' : url, 'host_x');
  const t0 = Date.now();
  const made = await hw.createWorkspace({ host: host(), project, job: label, commit, fresh: true });
  assert.ok('workspace' in made, JSON.stringify(made));
  const w = (made as any).workspace;
  const out = windows
    ? `$o = Join-Path '${w.note}' 'out'; $b = New-Object byte[] ${MB64}; (New-Object Random).NextBytes($b); [IO.File]::WriteAllBytes((Join-Path $o 'big.bin'), $b); [IO.File]::WriteAllText((Join-Path $o 'small.txt'), 'hi')`
    : `head -c ${MB64} /dev/urandom > '${w.note}/out/big.bin' && printf hi > '${w.note}/out/small.txt'`;
  // A Git LFS file of the commit has its content on the host, not the pointer.
  const lfs = (await xfer.lfsFiles(repo, commit))[0];
  let lfsOk: boolean | null = null;
  if (lfs) {
    const p = `${w.note}/src/${lfs.path}`;
    const h = await hw.transport(host(), windows ? `(Get-FileHash -LiteralPath '${p.replace(/'/g, "''")}' -Algorithm SHA256).Hash.ToLower()` : `(sha256sum < '${p}' 2>/dev/null || shasum -a 256 < '${p}') | cut -d' ' -f1`);
    lfsOk = h.out.trim().split('\n').pop()!.trim() === lfs.oid;
  }
  const r = await hw.transport(host(), out);
  assert.equal(r.code, 0, r.err);
  const end = await hw.endWorkspace(w.id, true, ['out']);
  assert.ok(!('error' in end), JSON.stringify(end));
  const dir = (end as any).results;
  assert.equal(statSync(join(dir, 'out', 'big.bin')).size, MB64);
  assert.equal(readFileSync(join(dir, 'out', 'small.txt'), 'utf8'), 'hi');
  const row = get('SELECT * FROM host_workspaces WHERE id = ?', w.id)!;
  const res = { label, lfsOk, transfer: row.transfer, note: row.transfer_note, send_s: row.send_ms / 1000, send_mb: +(row.send_bytes / 1e6).toFixed(2), fetch_s: row.fetch_ms / 1000, fetch_mb: +(row.fetch_bytes / 1e6).toFixed(2), total_s: (Date.now() - t0) / 1000 };
  console.log(JSON.stringify(res));
  results.push(res);
  return res;
}

/**
 * A stuck transfer on the host: a tar that waits for data that never comes (the stall), and a script that never ends
 * (the timeout). Each must fail in time and leave nothing running on the host: the script's process (its HELM-PID,
 * read from a marker file the script writes) and its children are gone.
 */
async function stuck() {
  const { PassThrough } = await import('node:stream');
  const t0 = Date.now();
  const pidFile = windows ? `$HOME\\.helm-xfer-check\\stuck.pid` : '"$HOME/.helm-xfer-check/stuck.pid"';
  const record = windows ? `[void][IO.Directory]::CreateDirectory("$HOME\\.helm-xfer-check\\stuck"); [IO.File]::WriteAllText("${pidFile}", "$PID")` : `mkdir -p "$HOME/.helm-xfer-check/stuck" && echo $ > ${pidFile}`;
  const tar = windows ? `& tar -x -f - -C "$HOME\\.helm-xfer-check\\stuck"` : 'tar -x -f - -C "$HOME/.helm-xfer-check/stuck"';
  const never = windows ? '& ping.exe -n 3600 127.0.0.1 | Out-Null' : 'sleep 3600 & wait';
  const gone = async () => {
    await new Promise((r) => setTimeout(r, 3000));
    const r = await hw.transport(host(), windows
      ? `$p = [int][IO.File]::ReadAllText("${pidFile}"); $kids = @(Get-CimInstance Win32_Process -Filter "ParentProcessId=$p"); if ((Get-Process -Id $p -ErrorAction SilentlyContinue) -or $kids.Count) { "alive $p $($kids.Count)" } else { 'gone' }`
      : `p=$(cat ${pidFile}); if kill -0 "$p" 2>/dev/null || pgrep -P "$p" >/dev/null; then echo "alive $p"; else echo gone; fi`);
    return r.out.trim().split('\n').pop()!.trim();
  };
  const stalled = await hw.transport(host(), `${record}\n${tar}`, new PassThrough(), null, { stallMs: 20_000 });
  const stallS = (Date.now() - t0) / 1000;
  assert.equal(stalled.code, 124, stalled.err);
  assert.ok(stallS < 60, `stalled transfer failed after ${stallS} s`);
  assert.equal(await gone(), 'gone', 'the stalled transfer left a process on the host');
  const t1 = Date.now();
  const hung = await hw.transport(host(), `${record}\n${never}`, null, null, { timeoutMs: 20_000 });
  const hungS = (Date.now() - t1) / 1000;
  assert.equal(hung.code, 124, hung.err);
  assert.ok(hungS < 60, `hung script failed after ${hungS} s`);
  assert.equal(await gone(), 'gone', 'the timed-out script left a process on the host');
  const res = { label: 'stuck', stall_fail_s: stallS, timeout_fail_s: hungS, orphans: 0 };
  console.log(JSON.stringify(res));
  results.push(res);
}

let ok = false;
try {
  const full = await job('http-full', prev, false);
  const inc = await job('http-incremental', head, false);
  const tar = await job('ssh-fallback', head, true);
  assert.equal(full.transfer, 'http', String(full.note));
  assert.equal(inc.transfer, 'http', String(inc.note));
  assert.ok(inc.send_mb < full.send_mb, 'the second bundle is incremental');
  assert.equal(tar.transfer, 'ssh');
  assert.notEqual(tar.lfsOk, false, 'LFS content on the host over SSH');
  await stuck();
  assert.notEqual(full.lfsOk, false, 'LFS content on the host');
  assert.notEqual(inc.lfsOk, false, 'LFS content on the host');
  console.log(`link measured: ${((host().link_bps ?? 0) / 1e6).toFixed(1)} MB/s`);
  ok = true;
} catch (err: any) {
  console.log(`FAILED: ${err.stack ?? err}`);
} finally {
  await wipe();
  await app.close();
}
console.log(`RESULT ${JSON.stringify({ target, platform, repo, results })}`);
rmSync(join(SCRATCH, 'hostdata'), { recursive: true, force: true });
console.log(ok ? 'OK: code and outputs moved over HTTP; the fallback went over SSH.' : 'FAILED');
process.exit(ok ? 0 : 1);
