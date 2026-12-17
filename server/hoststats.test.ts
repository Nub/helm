import './testenv.ts';
// Host stats collectors (hoststats.ts) on sample outputs: Linux and Windows with and without nvidia-smi, macOS, and
// missing tools giving null ("—" on the page), never an error. `node --test server/hoststats.test.ts`.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { parseUnixStats, parseWindowsStats, unixScript, windowsScript } = await import('./hoststats.ts');

const LINUX = `@load
6.41 5.30 2.41 14/1041 29128
@cpus
32
@stat
cpu  242115 0 27352 1211270 4013 2359 704 0 0 0
cpu  242211 0 27426 1212739 4014 2362 705 0 0 0
@meminfo
MemTotal:       31933032 kB
MemAvailable:   15526220 kB
@disk
/dev/nvme0n1p2   959783148 697047784 213907300      77% /
@gpu
21, 6608, 10240
`;

test('Linux with nvidia-smi: CPU, load, memory, disk and the GPU', () => {
  const s = parseUnixStats(LINUX);
  assert.equal(s.cpu, 11);
  assert.equal(s.load, '6.41 5.30 2.41');
  assert.equal(s.cpus, 32);
  assert.deepEqual(s.mem, { used: (31933032 - 15526220) * 1024, total: 31933032 * 1024 });
  assert.deepEqual(s.disk, { used: 697047784 * 1024, total: (697047784 + 213907300) * 1024 });
  assert.deepEqual(s.gpus, [{ util: 21, mem: { used: 6608 * 1048576, total: 10240 * 1048576 } }]);
});

test('Linux without nvidia-smi or /proc/stat: no GPUs and no CPU %, the rest still read', () => {
  const s = parseUnixStats(LINUX.replace(/@stat[\s\S]*?@meminfo/, '@stat\n@meminfo').replace(/@gpu\n21, 6608, 10240\n/, '@gpu\n'));
  assert.equal(s.cpu, null);
  assert.deepEqual(s.gpus, []);
  assert.ok(s.mem && s.disk);
});

test('macOS: top idle, memsize and vm_stat pages', () => {
  const s = parseUnixStats(`@load
{ 1.52 1.73 1.80 }
@cpus
10
@topcpu
CPU usage: 7.14% user, 10.71% sys, 82.14% idle
@memsize
17179869184
@vmstat
Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                               12345.
Pages active:                            400000.
Pages wired down:                        100000.
Pages occupied by compressor:             50000.
@disk
/dev/disk3s5  482797652 300000000 150000000    67%    /System/Volumes/Data
@gpu
`);
  assert.equal(s.cpu, 18);
  assert.equal(s.load, '1.52 1.73 1.80');
  assert.deepEqual(s.mem, { used: 550000 * 16384, total: 17179869184 });
  assert.deepEqual(s.gpus, []);
});

test('Windows with and without nvidia-smi', () => {
  const out = '@cpu\r\n37\r\n@cpus\r\n16\r\n@mem\r\n33461580 12000000\r\n@disk\r\n1000202039296 400000000000\r\n@gpu\r\n55, 2048, 8192\r\n';
  const s = parseWindowsStats(out);
  assert.equal(s.cpu, 37);
  assert.equal(s.cpus, 16);
  assert.deepEqual(s.mem, { used: (33461580 - 12000000) * 1024, total: 33461580 * 1024 });
  assert.deepEqual(s.disk, { used: 1000202039296 - 400000000000, total: 1000202039296 });
  assert.deepEqual(s.gpus, [{ util: 55, mem: { used: 2048 * 1048576, total: 8192 * 1048576 } }]);
  assert.deepEqual(parseWindowsStats(out.replace('55, 2048, 8192\r\n', '')).gpus, []);
});

test('missing tools and garbage give null, never an error', () => {
  for (const s of [parseUnixStats(''), parseUnixStats('@load\nnot a load\n@disk\ndf: no such file\n@gpu\nNVIDIA-SMI has failed\n'), parseWindowsStats('@cpu\n\n@mem\n\n')]) {
    assert.equal(s.cpu, null);
    assert.equal(s.mem, null);
    assert.equal(s.disk, null);
    assert.deepEqual(s.gpus, []);
  }
});

test('the collectors: the root path quoted for sh, Windows sent as one encoded PowerShell command', () => {
  assert.match(unixScript("~/work's"), /R="\$HOME"\/'work'\\''s'/);
  assert.match(unixScript(''), /R="\$HOME"/);
  const w = windowsScript('D:\\helm');
  assert.match(w, /^powershell -NoProfile -NonInteractive -EncodedCommand [A-Za-z0-9+/=]+$/);
  const ps = Buffer.from(w.split(' ').at(-1)!, 'base64').toString('utf16le');
  assert.match(ps, /\$drv = 'D:'/);
  assert.match(ps, /nvidia-smi --query-gpu/);
});

const PQ = `** WARNING: connection is not using a post-quantum key exchange algorithm.
** This session may be vulnerable to "store now, decrypt later" attacks.
** The server may need to be upgraded. See https://openssh.com/pq.html
`;

test('the post-quantum warning is stripped and never breaks Linux or Windows parsing', async () => {
  const { stripSshNoise } = await import('./hoststats.ts');
  assert.equal(stripSshNoise(PQ).trim(), '');
  assert.deepEqual(parseUnixStats(stripSshNoise(PQ + LINUX)), parseUnixStats(LINUX));
  // Even unstripped, the warning sits before the first section and is ignored.
  assert.deepEqual(parseUnixStats(PQ + LINUX), parseUnixStats(LINUX));
  const win = '@os\r\nWindows\r\n@cpu\r\n37\r\n@cpus\r\n16\r\n@mem\r\n33461580 12000000\r\n';
  assert.deepEqual(parseWindowsStats(PQ.replace(/\n/g, '\r\n') + win), parseWindowsStats(win));
});

test('detectPlatform: uname, the Windows collector, and cmd.exe or PowerShell not knowing sh', async () => {
  const { detectPlatform } = await import('./hoststats.ts');
  assert.equal(detectPlatform('@os\nLinux\n@load\n'), 'linux');
  assert.equal(detectPlatform('@os\nDarwin\n'), 'macos');
  assert.equal(detectPlatform('@os\r\nWindows\r\n@cpu\r\n3\r\n'), 'windows');
  assert.equal(detectPlatform('', `${PQ}'sh' is not recognized as an internal or external command,\r\noperable program or batch file.\r\n`), 'windows');
  assert.equal(detectPlatform('', "sh : The term 'sh' is not recognized as the name of a cmdlet, function, script file, or operable program."), 'windows');
  assert.equal(detectPlatform('', PQ), null);
  assert.equal(detectPlatform('', 'bash: powershell: command not found'), null);
});

/**
 * A stand-in ssh on PATH. "cmd": a Windows host whose login shell is cmd.exe (sh unknown, the PowerShell collector
 * answers). "linux": a Linux host (sh -s runs the real collector here, powershell is not found). Both print the
 * post-quantum warning on stderr first.
 */
async function fakeSsh(): Promise<string> {
  const { mkdtempSync, writeFileSync, chmodSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'helm-test-fakessh-'));
  writeFileSync(join(dir, 'ssh'), `#!/bin/sh
for a; do last="$a"; done
printf '%s' '${PQ}' >&2
case "$FAKE_SSH:$last" in
  cmd:"sh -s") cat >/dev/null; printf "'sh' is not recognized as an internal or external command,\\r\\noperable program or batch file.\\r\\n" >&2; exit 1 ;;
  cmd:powershell*) printf '@os\\r\\nWindows\\r\\n@cpu\\r\\n37\\r\\n@cpus\\r\\n16\\r\\n@mem\\r\\n33461580 12000000\\r\\n@disk\\r\\n1000202039296 400000000000\\r\\n@gpu\\r\\n55, 2048, 8192\\r\\n@gpuapps\\r\\n'; exit 0 ;;
  linux:"sh -s") exec sh -s ;;
  linux:powershell*) echo 'bash: line 1: powershell: command not found' >&2; exit 127 ;;
  mute:*) cat >/dev/null 2>&1; echo 'boom' >&2; exit 1 ;;
esac
exit 255
`);
  chmodSync(join(dir, 'ssh'), 0o755);
  return dir;
}

test('a host answering like cmd.exe is found to be Windows, saved so, and read by the PowerShell collector', async () => {
  const hosts = await import('./hosts.ts');
  const db = await import('./db.ts');
  const dir = await fakeSsh();
  const path = process.env.PATH;
  process.env.PATH = `${dir}:${path}`;
  try {
    process.env.FAKE_SSH = 'cmd';
    db.run("INSERT INTO hosts (id, name, ssh_target, platform, created_at, updated_at) VALUES ('host_cmd', 'gamer', 'gamer', 'linux', ?, ?)", db.now(), db.now());
    await hosts.checkHost('host_cmd');
    let h = db.get('SELECT * FROM hosts WHERE id = ?', 'host_cmd')!;
    assert.equal(h.platform, 'windows');
    assert.equal(h.check_state, 'online');
    assert.equal(h.check_error, '', 'the post-quantum warning is not an error');
    const s = JSON.parse(h.stats);
    assert.equal(s.cpu, 37);
    assert.equal(s.cpus, 16);
    assert.deepEqual(s.gpus, [{ util: 55, mem: { used: 2048 * 1048576, total: 8192 * 1048576 } }]);
    // The next check goes straight to PowerShell and stays Windows.
    await hosts.checkHost('host_cmd');
    h = db.get('SELECT * FROM hosts WHERE id = ?', 'host_cmd')!;
    assert.equal(h.platform, 'windows');
    assert.equal(JSON.parse(h.stats).cpu, 37);

    // The reverse: stored as Windows, but a Linux shell answers.
    process.env.FAKE_SSH = 'linux';
    db.run("INSERT INTO hosts (id, name, ssh_target, platform, created_at, updated_at) VALUES ('host_lin', 'box', 'box', 'windows', ?, ?)", db.now(), db.now());
    await hosts.checkHost('host_lin');
    h = db.get('SELECT * FROM hosts WHERE id = ?', 'host_lin')!;
    assert.equal(h.platform, process.platform === 'darwin' ? 'macos' : 'linux');
    assert.equal(h.check_state, 'online');
    assert.equal(h.check_error, '');
    assert.ok(JSON.parse(h.stats).mem, 'read by the Unix collector');

    // Logged in, but the answer shows no platform: an error on the host, not "online".
    process.env.FAKE_SSH = 'mute';
    await hosts.checkHost('host_lin');
    h = db.get('SELECT * FROM hosts WHERE id = ?', 'host_lin')!;
    assert.equal(h.check_state, 'offline');
    assert.match(h.check_error, /Could not tell the host's platform: boom/);
  } finally {
    process.env.PATH = path;
    delete process.env.FAKE_SSH;
    const { rmSync } = await import('node:fs');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the page heartbeat samples at most every 15 s, and nothing samples without it', async () => {
  const hosts = await import('./hosts.ts');
  const db = await import('./db.ts');
  const local = hosts.localHost();
  assert.equal(hosts.sampleForPage(), true, 'an open page gets a sample');
  assert.equal(hosts.sampleForPage(), false, 'a second page within the window shares it');
  // The local sample lands (the same Unix collector, run with sh).
  for (let i = 0; i < 50 && !db.get('SELECT stats FROM hosts WHERE id = ?', local.id)?.stats; i++) await new Promise((r) => setTimeout(r, 100));
  const stats = JSON.parse(db.get('SELECT stats FROM hosts WHERE id = ?', local.id)!.stats);
  assert.ok(stats.mem && stats.disk, 'memory and disk read on this machine');
  const at = db.get('SELECT checked_at FROM hosts WHERE id = ?', local.id)!.checked_at;
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(db.get('SELECT checked_at FROM hosts WHERE id = ?', local.id)!.checked_at, at, 'no page, no sample: nothing runs on a timer for it');
  hosts.stopHealthChecks();
});
