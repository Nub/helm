import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';
import { all, db, get, now, run } from './db.ts';
import type { Row } from './db.ts';
import { platformOf, remoteCommand } from './hostwork.ts';
import { stripSshNoise } from './hoststats.ts';
import { RAISE_OOM_SHELL } from './oom.ts';
import { touchProject } from './store.ts';

/**
 * Supervised host jobs: every command Helm runs for an agent (hostjobs.ts) runs detached on its host, watched by short
 * SSH rounds, so a dropped connection, a stall or a runaway costs minutes, not hours.
 *
 * - Start: the command is written into a job folder on the host (~/.helm-jobs/<id>) and started detached: Linux and
 *   macOS `setsid nohup` (its own session, so the whole tree is found and stopped by session id), Windows through
 *   Win32_Process.Create (outside the SSH session's job object, so it outlives the connection). Output goes to `log`,
 *   the exit code to `exit`; the job gets HELM_HEARTBEAT, a file it may touch to say it is alive.
 * - Follow: every ROUND_MS one SSH round (keepalives, connect timeout, its own timeout) reads the new output into the
 *   local output file, the exit code, the CPU time of the job's process tree, whether the tree is using a GPU, the
 *   heartbeat file and an extension the agent wrote (max_min). A failed or killed round is simply retried next time:
 *   the job never depended on it. After LOST_MS of failed rounds Helm gives up and tells the agent.
 * - Signs of life: output growth (HELM-PROGRESS and HELM-ALIVE lines included), a heartbeat touch, CPU or GPU use by
 *   the tree. Any one resets the silence clock; none for the silence window (max(5 min, 25% of the estimate)) is a
 *   stall. Running past the estimate is only an overrun (shown on the banner).
 * - Ceiling: a live job is stopped only at max(4x estimate, 4 h), or HELM_MAX_MIN; the agent is warned at 90% with
 *   the command that extends it.
 * - Stop (stall, ceiling): one round records the process tree and nvidia-smi, kills the tree (session / taskkill /T
 *   /F), takes the last output and removes the folder; hostjobs.ts ends the lease and wakes the agent with it.
 *   HELM_RETRY=1 runs a stopped job once more first.
 * State is in host_jobs (the runner may restart: a job still running on its host is followed again).
 */

db.exec(`
CREATE TABLE IF NOT EXISTS host_jobs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  host_id TEXT NOT NULL,
  command TEXT NOT NULL,
  cwd TEXT NOT NULL DEFAULT '',
  filter TEXT,
  out_file TEXT NOT NULL,
  offset INTEGER NOT NULL DEFAULT 0,
  pid INTEGER,
  started_at INTEGER NOT NULL,
  silence_ms INTEGER,
  ceiling_ms INTEGER NOT NULL,
  warned INTEGER NOT NULL DEFAULT 0,
  last_life_at INTEGER NOT NULL,
  last_round_at INTEGER,
  cpu_ms INTEGER,
  beat TEXT,
  fail_since INTEGER,
  retry INTEGER NOT NULL DEFAULT 0,
  retried INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'starting',
  reason TEXT,
  exit_code INTEGER,
  findings TEXT,
  ended_at INTEGER
);
CREATE INDEX IF NOT EXISTS host_jobs_state ON host_jobs(state);
`);

const MIN = 60_000;
export const ROUND_MS = 15_000;
export const ROUND_TIMEOUT_MS = 60_000;
export const MIN_SILENCE_MS = 5 * MIN;
export const MIN_CEILING_MS = 240 * MIN;
export const LOST_MS = 30 * MIN;
const CHUNK = 262_144;

/** The folder jobs live in on a bash host (tests point it at scratch). */
let unixRoot = '$HOME/.helm-jobs';
export const setUnixJobRoot = (r: string) => {
  unixRoot = r;
};
export const unixDir = (id: string) => `${unixRoot}/${id}`;
const winDir = (id: string) => `(Join-Path $HOME '.helm-jobs\\${id}')`;
const sq = (s: string) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const psq = (s: string) => `'${String(s).replace(/'/g, "''")}'`;
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');

/** The stall window for a job expected to take `estimate`: at least five minutes, a quarter of the estimate. */
export const silenceFor = (estimate: number | null) => Math.max(MIN_SILENCE_MS, Math.round(0.25 * (estimate ?? 0)));
/** The hard ceiling: HELM_MAX_MIN, else four times the estimate, at least four hours. */
export const ceilingFor = (estimate: number | null, maxMs: number | null) => maxMs ?? Math.max(MIN_CEILING_MS, 4 * (estimate ?? 0));

// ---------- the scripts (exported for tests) ----------

/** Session members of the job (Linux /proc by session id; elsewhere ps descendants): `@pids` and `@cpu` (ms). */
const UNIX_TREE = [
  "P=$(cat \"$D/pid\" 2>/dev/null); PIDS=\"\"; CPU=0",
  "tree() {",
  "  PIDS=\"\"; CPU=0",
  "  [ -n \"$P\" ] || return 0",
  "  if [ -d /proc/self ]; then",
  "    HZ=$(getconf CLK_TCK 2>/dev/null || echo 100)",
  "    for f in /proc/[0-9]*/stat; do",
  "      { read -r s < \"$f\"; } 2>/dev/null || continue",
  "      r=${s##*) }; set -- $r",
  "      [ \"$4\" = \"$P\" ] || continue",
  "      p=${f#/proc/}; PIDS=\"$PIDS ${p%/stat}\"",
  "      CPU=$((CPU + (${12} + ${13} + ${14} + ${15}) * 1000 / HZ))",
  "    done",
  "  else",
  "    eval \"$(ps -A -o pid=,ppid=,time= 2>/dev/null | awk -v root=\"$P\" '{ pp[$1]=$2; t=$3; n=split(t,a,\":\"); s=0; for(i=1;i<=n;i++) s=s*60+a[i]; tm[$1]=s }",
  "      END { keep[root]=1; ch=1; while(ch){ ch=0; for(p in pp) if(!(p in keep) && (pp[p] in keep)){ keep[p]=1; ch=1 } } ids=\"\"; c=0; for(p in keep) if(p in tm){ ids=ids\" \"p; c+=tm[p]*1000 } printf \"PIDS=\\\"%s\\\"; CPU=%d\\n\", ids, c }')\"",
  "  fi",
  "}",
  "tree",
].join('\n');

/** Start: write the command and its runner into the job folder, start it detached, print `@pid`. */
export function unixStart(dir: string, cwd: string, command: string): string {
  return [
    `D="${dir}"`,
    `mkdir -p "$D" || exit 3`,
    `printf %s ${sq(b64(command))} | base64 -d > "$D/cmd" || exit 3`,
    `cat > "$D/run" <<'HELMRUN'`,
    `D="$1"; cd "$2" 2>/dev/null || cd "$HOME" 2>/dev/null`,
    `export HELM_HEARTBEAT="$D/heartbeat"`,
    // An agent's command: picked before Helm when memory runs out (oom.ts).
    RAISE_OOM_SHELL,
    `bash "$D/cmd" > "$D/log" 2>&1 < /dev/null`,
    `c=$?; echo "$c" > "$D/exit.tmp" && mv "$D/exit.tmp" "$D/exit"`,
    `HELMRUN`,
    `: > "$D/log"`,
    `if command -v setsid >/dev/null 2>&1; then setsid nohup bash "$D/run" "$D" ${sq(cwd)} > /dev/null 2>&1 < /dev/null &`,
    `else nohup bash "$D/run" "$D" ${sq(cwd)} > /dev/null 2>&1 < /dev/null & fi`,
    `echo $! > "$D/pid"; echo "@pid $!"`,
  ].join('\n');
}

const UNIX_DATA = (offset: number) => `printf '@data '; tail -c +${offset + 1} "$D/log" 2>/dev/null | head -c ${CHUNK} | base64 | tr -d '\\n'; echo`;

/** One follow round: liveness, CPU, GPU, heartbeat, extension, exit code and the new output. */
export function unixProbe(dir: string, offset: number): string {
  return [
    `D="${dir}"`,
    UNIX_TREE,
    `echo "@pids $PIDS"; echo "@cpu $CPU"`,
    `echo "@exit $(cat "$D/exit" 2>/dev/null)"`,
    `echo "@size $(wc -c < "$D/log" 2>/dev/null | tr -d ' ')"`,
    `echo "@beat $(stat -c '%Y.%s' "$D/heartbeat" 2>/dev/null || stat -f '%m.%z' "$D/heartbeat" 2>/dev/null)"`,
    `echo "@max $(cat "$D/max_min" 2>/dev/null | tr -cd '0-9')"`,
    `if [ -n "$PIDS" ] && command -v nvidia-smi >/dev/null 2>&1; then`,
    `  apps=" $(nvidia-smi --query-compute-apps=pid --format=csv,noheader,nounits 2>/dev/null | tr -d ' ' | tr '\\n' ' ') "`,
    `  for p in $PIDS; do case "$apps" in *" $p "*) echo "@gpu $(nvidia-smi --query-gpu=utilization.gpu --format=csv,noheader,nounits 2>/dev/null | tr -d ' ' | sort -n | tail -1)"; break;; esac; done`,
    `fi`,
    UNIX_DATA(offset),
  ].join('\n');
}

/** Stop: record the tree and the GPUs, kill the whole session, read the last output, remove the folder. */
export function unixStop(dir: string, offset: number): string {
  return [
    `D="${dir}"`,
    UNIX_TREE,
    `echo "@tree"; [ -n "$PIDS" ] && ps -o pid,ppid,stat,etime,time,args -p "$(echo $PIDS | tr ' ' ',')" 2>/dev/null | cut -c1-200 | head -40`,
    `echo "@nvidia"; command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi 2>&1 | head -30`,
    `[ -n "$P" ] && kill -TERM -- -"$P" 2>/dev/null; for p in $PIDS; do kill -TERM "$p" 2>/dev/null; done`,
    `[ -n "$PIDS" ] && sleep 2; tree`,
    `[ -n "$P" ] && kill -KILL -- -"$P" 2>/dev/null; for p in $PIDS; do kill -KILL "$p" 2>/dev/null; done`,
    UNIX_DATA(offset),
    `rm -rf "$D"; echo "@stopped"`,
  ].join('\n');
}
export const unixClean = (dir: string) => `rm -rf "${dir}"`;

const PS_TREE = String.raw`$ErrorActionPreference = 'SilentlyContinue'
$P = 0; try { $P = [int]([IO.File]::ReadAllText("$D\pid").Trim()) } catch {}
function Tree { $script:procs = @(Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, CommandLine)
  $t = New-Object System.Collections.ArrayList; if ($P -eq 0) { return ,$t }
  if ($procs | Where-Object { $_.ProcessId -eq $P }) { [void]$t.Add($P) }
  $q = New-Object System.Collections.Queue; $q.Enqueue($P)
  while ($q.Count) { $x = $q.Dequeue(); foreach ($c in $procs) { if ($c.ParentProcessId -eq $x -and $c.ProcessId -ne $x -and -not $t.Contains([int]$c.ProcessId)) { [void]$t.Add([int]$c.ProcessId); $q.Enqueue([int]$c.ProcessId) } } }
  return ,$t }
$tree = Tree`;

const PS_DATA = (offset: number) => String.raw`$n = 0; $buf = New-Object byte[] ${CHUNK}
try { $fs = [IO.File]::Open("$D\log", 'Open', 'Read', 'ReadWrite'); [void]$fs.Seek(${offset}, 'Begin'); $n = $fs.Read($buf, 0, ${CHUNK}); $fs.Close() } catch {}
'@data ' + [Convert]::ToBase64String($buf, 0, $n)`;

/**
 * Windows start: the command becomes job.cmd (run by cmd.exe as OpenSSH would), run.ps1 waits for it and writes the
 * exit code; Win32_Process.Create starts run.ps1 outside the SSH session, so the job outlives the connection.
 */
export function psStart(id: string, cwd: string, command: string): string {
  const runner = [
    `param($D, $W)`,
    `$env:HELM_HEARTBEAT = Join-Path $D 'heartbeat'`,
    `try { if ($W) { Set-Location -LiteralPath $W } else { Set-Location $HOME } } catch { Set-Location $HOME }`,
    `$p = Start-Process -FilePath cmd.exe -ArgumentList ('/d /s /c ""' + $D + '\\job.cmd" > "' + $D + '\\log" 2>&1"') -NoNewWindow -PassThru`,
    `$null = $p.Handle`,
    `$p.WaitForExit()`,
    `[IO.File]::WriteAllText("$D\\exit.tmp", [string]$p.ExitCode)`,
    `Move-Item -Force -LiteralPath "$D\\exit.tmp" -Destination "$D\\exit"`,
  ].join('\r\n');
  return [
    `$ErrorActionPreference = 'Stop'`,
    `$D = ${winDir(id)}`,
    `[void][IO.Directory]::CreateDirectory($D)`,
    `[IO.File]::WriteAllText("$D\\job.cmd", "@echo off\`r\`n" + [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(command)}')) + "\`r\`n")`,
    `[IO.File]::WriteAllText("$D\\log", '')`,
    `[IO.File]::WriteAllText("$D\\run.ps1", [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(runner)}')))`,
    `$cl = 'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $D + '\\run.ps1" "' + $D + '" "' + ${psq(cwd)} + '"'`,
    `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cl; CurrentDirectory = $D }`,
    `if ($r.ReturnValue -ne 0) { [Console]::Error.WriteLine("Win32_Process.Create failed: $($r.ReturnValue)"); exit 3 }`,
    `[IO.File]::WriteAllText("$D\\pid", [string]$r.ProcessId)`,
    `'@pid ' + $r.ProcessId`,
  ].join('\n');
}

export function psProbe(id: string, offset: number): string {
  return [
    `$D = ${winDir(id)}`,
    PS_TREE,
    `'@pids ' + ($tree -join ' ')`,
    `$cpu = 0.0; foreach ($i in $tree) { $g = Get-Process -Id $i; if ($g) { $cpu += $g.TotalProcessorTime.TotalMilliseconds } }; '@cpu ' + [long]$cpu`,
    `$e = ''; if ([IO.File]::Exists("$D\\exit")) { $e = [IO.File]::ReadAllText("$D\\exit").Trim() }; '@exit ' + $e`,
    `$s = 0; if ([IO.File]::Exists("$D\\log")) { $s = (New-Object IO.FileInfo "$D\\log").Length }; '@size ' + $s`,
    `$b = ''; if ([IO.File]::Exists("$D\\heartbeat")) { $f = New-Object IO.FileInfo "$D\\heartbeat"; $b = '' + $f.LastWriteTimeUtc.Ticks + '.' + $f.Length }; '@beat ' + $b`,
    `$m = ''; if ([IO.File]::Exists("$D\\max_min")) { $m = ([IO.File]::ReadAllText("$D\\max_min") -replace '[^0-9]', '') }; '@max ' + $m`,
    `if ($tree.Count -and (Get-Command nvidia-smi)) { $apps = @(& nvidia-smi --query-compute-apps=pid --format=csv,noheader,nounits) | ForEach-Object { "$_".Trim() }`,
    `  foreach ($i in $tree) { if ($apps -contains "$i") { '@gpu ' + (@(& nvidia-smi --query-gpu=utilization.gpu --format=csv,noheader,nounits) | ForEach-Object { [int]"$_".Trim() } | Sort-Object | Select-Object -Last 1); break } } }`,
    PS_DATA(offset),
  ].join('\n');
}

export function psStop(id: string, offset: number): string {
  return [
    `$D = ${winDir(id)}`,
    PS_TREE,
    `'@tree'; $procs | Where-Object { $tree.Contains([int]$_.ProcessId) } | ForEach-Object { $c = '' + $_.CommandLine; '{0} {1} {2} {3}' -f $_.ProcessId, $_.ParentProcessId, $_.Name, $c.Substring(0, [Math]::Min(150, $c.Length)) } | Select-Object -First 40`,
    `'@nvidia'; if (Get-Command nvidia-smi) { & nvidia-smi 2>&1 | Select-Object -First 30 }`,
    `if ($P) { & taskkill.exe /T /F /PID $P 2>&1 | Out-Null }`,
    `foreach ($i in $tree) { Stop-Process -Id $i -Force }`,
    `Start-Sleep -Seconds 1`,
    PS_DATA(offset),
    `Remove-Item -Recurse -Force -LiteralPath $D; '@stopped'`,
  ].join('\n');
}
export const psClean = (id: string) => `Remove-Item -Recurse -Force -LiteralPath ${winDir(id)} -ErrorAction SilentlyContinue`;

/** A round's answer as sections: `@name value` lines start one; the lines after it belong to it. */
export function parseRound(out: string): Map<string, string> {
  const m = new Map<string, string>();
  let cur = '';
  for (const line of String(out).replace(/\r/g, '').split('\n')) {
    const h = /^@([a-z]+)(?: (.*))?$/.exec(line);
    if (h) {
      cur = h[1];
      m.set(cur, (h[2] ?? '').trim());
    } else if (cur) m.set(cur, `${m.get(cur) ? `${m.get(cur)}\n` : ''}${line}`);
  }
  for (const [k, v] of m) m.set(k, v.trimEnd());
  return m;
}

// ---------- rounds ----------

type Round = { code: number; out: string; err: string };
const inflight = new Map<string, ChildProcess>();

/** One round on the job's host: bash here, ssh with keepalives elsewhere; killed after ROUND_TIMEOUT_MS. */
function round(host: Row, script: string, env?: NodeJS.ProcessEnv, key?: string): Promise<Round> {
  return new Promise((resolve) => {
    const windows = platformOf(host) === 'windows';
    const remote = host.is_local ? null : remoteCommand(host, script, false, ROUND_TIMEOUT_MS);
    const args = host.is_local
      ? ['--noprofile', '--norc', '-s']
      : ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '-T', ...(host.port ? ['-p', String(host.port)] : []), '--', host.ssh_target, remote!.command];
    const child = spawn(host.is_local ? 'bash' : 'ssh', args, { stdio: ['pipe', 'pipe', 'pipe'], env: env ?? process.env });
    if (key) inflight.set(key, child);
    let out = '';
    let err = '';
    child.stdout!.on('data', (d) => (out += d));
    child.stderr!.on('data', (d) => (err = (err + d).slice(-4000)));
    child.stdin!.on('error', () => {});
    child.stdin!.end(host.is_local ? script : windows ? (remote!.stdin ?? '') : '');
    // A hung round is killed and counts as failed, even if something still holds its pipes.
    const kill = setTimeout(() => {
      child.kill('SIGKILL');
      finish(255);
    }, ROUND_TIMEOUT_MS);
    let done = false;
    const finish = (code: number) => {
      if (done) return;
      done = true;
      clearTimeout(kill);
      if (key && inflight.get(key) === child) inflight.delete(key);
      resolve({ code, out: stripSshNoise(out), err: stripSshNoise(err) });
    };
    child.on('error', (e) => {
      err = String(e);
      finish(127);
    });
    child.on('close', (code, signal) => finish(code ?? (signal ? 255 : 1)));
  });
}
/** Pause (STOP) or resume (CONT) a running job's whole tree on its host; false where Helm cannot (Windows). */
export async function signalJob(id: string, sig: 'STOP' | 'CONT'): Promise<boolean> {
  const j = get('SELECT * FROM host_jobs WHERE id = ?', id);
  const host = j && hostOf(j.host_id);
  if (!j || !host || platformOf(host) === 'windows') return false;
  const r = await round(host, [`D="${dirFor(host, j.id)}"`, UNIX_TREE, `for p in $PIDS; do kill -${sig} "$p" 2>/dev/null; done`, 'echo "@done"'].join('\n'));
  return r.code === 0 && parseRound(r.out).has('done');
}

/** hostenforce.ts: a running job seen on or off the GPU; true while Helm holds it paused for the GPU lease. */
let gpuHook: (job: Row, host: Row, onGpu: boolean) => boolean = () => false;
export const onJobGpu = (fn: typeof gpuHook) => {
  gpuHook = fn;
};

/** Tests: the round in flight for a job (to kill it, as a dropped connection would). */
export const roundOf = (id: string) => inflight.get(id);

const hostOf = (id: string) => get('SELECT * FROM hosts WHERE id = ?', id);
const dirFor = (host: Row, id: string) => unixDir(id);
const startScript = (host: Row, j: Row) => (platformOf(host) === 'windows' ? psStart(j.id, j.cwd, j.command) : unixStart(dirFor(host, j.id), j.cwd, j.command));
const probeScript = (host: Row, j: Row) => (platformOf(host) === 'windows' ? psProbe(j.id, Number(j.offset)) : unixProbe(dirFor(host, j.id), Number(j.offset)));
const stopScript = (host: Row, j: Row) => (platformOf(host) === 'windows' ? psStop(j.id, Number(j.offset)) : unixStop(dirFor(host, j.id), Number(j.offset)));
const cleanScript = (host: Row, j: Row) => (platformOf(host) === 'windows' ? psClean(j.id) : unixClean(dirFor(host, j.id)));

/** The command that extends a job's ceiling to `min` minutes, as the agent would type it. */
export function extendCommand(host: Row, id: string, min: number): string {
  if (platformOf(host) === 'windows') return `ssh ${host.ssh_target} "echo ${min}> %USERPROFILE%\\.helm-jobs\\${id}\\max_min"`;
  const file = `${unixDir(id).replace('$HOME', '~')}/max_min`;
  return host.is_local ? `echo ${min} > ${file}` : `ssh ${host.ssh_target} 'echo ${min} > ${file}'`;
}

// ---------- the job's life ----------

export type JobEnd = {
  /** exit: it ended by itself; stall / ceiling: Helm stopped it; lost: no answer from the host for LOST_MS; start: it never started. */
  reason: 'exit' | 'stall' | 'ceiling' | 'lost' | 'start';
  code: number | null;
  /** Minutes of silence (stall) or of running (ceiling). */
  minutes: number;
  findings: string;
  retried: number;
  /** For a job whose command ended in a local filter (`ssh host cmd | tail`): that filter's output on the whole log. */
  filtered: string | null;
};
let ended: (id: string, end: JobEnd) => void = () => {};
let warn: (id: string, text: string) => void = () => {};
/** hostjobs.ts: what happens when a job ends (the agent told, the lease ended), and the ceiling warning. */
export const onSupervised = (hooks: { ended: typeof ended; warn: typeof warn }) => {
  ended = hooks.ended;
  warn = hooks.warn;
};

export type StartJob = {
  id: string;
  projectId: string;
  agentId: string;
  host: Row;
  /** What runs on the host (bash there; cmd.exe on Windows). */
  command: string;
  /** Where it runs ('' for the login folder). */
  cwd: string;
  filter: string | null;
  outFile: string;
  env?: NodeJS.ProcessEnv;
  estimateMs: number | null;
  maxMs: number | null;
  retry: boolean;
  /** false: no silence watch (a local command that reaches another machine itself: its work is not seen here). */
  watchSilence: boolean;
};

const envs = new Map<string, NodeJS.ProcessEnv>();

/** Start a supervised job: its row now, the start round in the background. */
export function startSupervised(j: StartJob) {
  writeFileSync(j.outFile, '');
  run(
    'INSERT OR REPLACE INTO host_jobs (id, project_id, agent_id, host_id, command, cwd, filter, out_file, started_at, silence_ms, ceiling_ms, last_life_at, retry) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
    j.id, j.projectId, j.agentId, j.host.id, j.command, j.cwd, j.filter, j.outFile, now(), j.watchSilence ? silenceFor(j.estimateMs) : null, ceilingFor(j.estimateMs, j.maxMs), now(), j.retry ? 1 : 0,
  );
  if (j.env) envs.set(j.id, j.env);
  return launchRound(j.id);
}

async function launchRound(id: string) {
  const j = get('SELECT * FROM host_jobs WHERE id = ?', id);
  const host = j && hostOf(j.host_id);
  if (!j || !host) return;
  const r = await round(host, startScript(host, j), envs.get(id), id);
  const pid = Number(parseRound(r.out).get('pid'));
  const cur = get('SELECT state FROM host_jobs WHERE id = ?', id);
  if (!cur || cur.state !== 'starting') return;
  if (r.code !== 0 || !pid) {
    finish(id, { reason: 'start', code: r.code, minutes: 0, findings: (r.err || r.out).trim().slice(-1500), retried: Number(j.retried), filtered: null });
    return;
  }
  run("UPDATE host_jobs SET state = 'running', pid = ?, last_life_at = ?, last_round_at = ? WHERE id = ?", pid, now(), now(), id);
}

function finish(id: string, end: JobEnd) {
  envs.delete(id);
  run("UPDATE host_jobs SET state = 'ended', reason = ?, exit_code = ?, findings = ?, ended_at = ? WHERE id = ? AND state IN ('starting', 'running', 'stopping')", end.reason, end.code, end.findings, now(), id);
  ended(id, end);
}

/** Append a round's output chunk to the local file; returns its length. */
function takeData(j: Row, data: string | undefined): number {
  const buf = Buffer.from(String(data ?? '').replace(/\s+/g, ''), 'base64');
  if (!buf.length) return 0;
  try {
    appendFileSync(String(j.out_file), buf);
  } catch {}
  run('UPDATE host_jobs SET offset = offset + ? WHERE id = ?', buf.length, j.id);
  return buf.length;
}

/** A local filter after the ssh (`| tail -20`) run on the whole log, as it would have run on the stream. */
function runFilter(filter: string, file: string, env?: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn('bash', ['-c', `${filter} < ${sq(file)}`], { stdio: ['ignore', 'pipe', 'pipe'], env: env ?? process.env });
    let out = '';
    child.stdout!.on('data', (d) => (out = (out + d).slice(-20000)));
    child.stderr!.on('data', (d) => (out = (out + d).slice(-20000)));
    const kill = setTimeout(() => child.kill('SIGKILL'), 30_000);
    child.on('close', () => {
      clearTimeout(kill);
      resolve(out);
    });
    child.on('error', () => resolve(out));
  });
}

/** One follow round of a running job, and what follows from it. */
async function follow(j: Row) {
  const host = hostOf(j.host_id);
  if (!host) return;
  const r = await round(host, probeScript(host, j), envs.get(j.id), j.id);
  const cur = get('SELECT * FROM host_jobs WHERE id = ?', j.id);
  if (!cur || cur.state !== 'running') return;
  const t = now();
  const ans = parseRound(r.out);
  if (r.code !== 0 || !ans.has('exit')) {
    // A dropped or failed round: the job does not depend on it. Tried again next round, given up after LOST_MS.
    const since = cur.fail_since == null ? t : Number(cur.fail_since);
    if (cur.fail_since == null) run('UPDATE host_jobs SET fail_since = ? WHERE id = ?', t, j.id);
    if (t - since >= LOST_MS) finish(j.id, { reason: 'lost', code: null, minutes: Math.round((t - since) / MIN), findings: (r.err || r.out).trim().slice(-1500), retried: Number(cur.retried), filtered: null });
    return;
  }
  const got = takeData(cur, ans.get('data'));
  const size = Number(ans.get('size') || 0);
  const offset = Number(cur.offset) + got;
  const cpu = Number(ans.get('cpu') || 0);
  const wall = t - Number(cur.last_round_at ?? cur.started_at);
  const cpuLife = cur.cpu_ms != null && cpu - Number(cur.cpu_ms) >= Math.max(500, 0.01 * wall);
  const beat = ans.get('beat') || '';
  const beatLife = !!beat && beat !== (cur.beat ?? '');
  const gpuLife = Number(ans.get('gpu') || 0) >= 5;
  // On the GPU: hostenforce.ts checks its agent holds the GPU lease; a job Helm paused for it is alive, not stalled.
  let paused = false;
  try {
    paused = gpuHook(cur, host, ans.has('gpu'));
  } catch (err) {
    console.error('GPU lease enforcement failed:', err);
  }
  const life = got > 0 || cpuLife || beatLife || gpuLife || paused;
  const max = Number(ans.get('max') || 0);
  const ceiling = max * MIN > Number(cur.ceiling_ms) ? max * MIN : Number(cur.ceiling_ms);
  run(
    'UPDATE host_jobs SET fail_since = NULL, last_round_at = ?, cpu_ms = ?, beat = ?, last_life_at = ?, ceiling_ms = ?, warned = ? WHERE id = ?',
    t, cpu, beat, life ? t : Number(cur.last_life_at), ceiling, ceiling > Number(cur.ceiling_ms) ? 0 : Number(cur.warned), j.id,
  );
  const exit = ans.get('exit') ?? '';
  const alive = !!(ans.get('pids') ?? '').trim();
  if (exit !== '' || !alive) {
    // Ended (or vanished with no exit code): the rest of its output first.
    if (offset < size) return;
    const filtered = cur.filter ? await runFilter(String(cur.filter), String(cur.out_file), envs.get(j.id)) : null;
    void round(host, cleanScript(host, cur));
    finish(j.id, { reason: 'exit', code: exit !== '' ? Number(exit) : null, minutes: Math.round((t - Number(cur.started_at)) / MIN), findings: '', retried: Number(cur.retried), filtered });
    return;
  }
  const runFor = t - Number(cur.started_at);
  if (runFor >= ceiling) return stop(j.id, 'ceiling', Math.round(ceiling / MIN));
  if (cur.silence_ms != null && t - (life ? t : Number(cur.last_life_at)) >= Number(cur.silence_ms)) return stop(j.id, 'stall', Math.round((t - Number(cur.last_life_at)) / MIN));
  if (!Number(cur.warned) && runFor >= 0.9 * ceiling) {
    run('UPDATE host_jobs SET warned = 1 WHERE id = ?', j.id);
    const more = Math.round((2 * ceiling) / MIN);
    warn(j.id, `It has run ${Math.round(runFor / MIN)} min and Helm stops it at ${Math.round(ceiling / MIN)} min. If it is still doing useful work, extend it: \`${extendCommand(host, j.id, more)}\` (minutes from its start).`);
  }
}

/** Stop a job on its host (stall, ceiling, or its agent stopped): tree and GPUs recorded, tree killed, folder removed. */
async function stop(id: string, reason: 'stall' | 'ceiling' | 'cancel', minutes: number) {
  const j = get('SELECT * FROM host_jobs WHERE id = ?', id);
  const host = j && hostOf(j.host_id);
  if (!j || !host) return;
  run("UPDATE host_jobs SET state = 'stopping' WHERE id = ?", id);
  const r = await round(host, stopScript(host, j), envs.get(id), id);
  const ans = parseRound(r.out);
  takeData(j, ans.get('data'));
  if (reason === 'cancel') {
    envs.delete(id);
    run("UPDATE host_jobs SET state = 'ended', reason = 'cancel', ended_at = ? WHERE id = ?", now(), id);
    return;
  }
  const findings = [
    `Process tree:\n${(ans.get('tree') || '(none left)').trim()}`,
    ans.get('nvidia')?.trim() ? `nvidia-smi:\n${ans.get('nvidia')!.trim()}` : '',
    r.code !== 0 || !ans.has('stopped') ? `Stopping it may have failed: ${(r.err || 'no answer from the host').trim().slice(-400)}` : '',
  ].filter(Boolean).join('\n');
  if (Number(j.retry) > 0) {
    const t = now();
    try {
      appendFileSync(String(j.out_file), `\n--- Helm stopped it (${reason === 'stall' ? `${minutes} min of silence` : `ceiling, ${minutes} min`}) and runs it once more ---\n`);
    } catch {}
    run("UPDATE host_jobs SET state = 'starting', retry = 0, retried = retried + 1, findings = ?, offset = 0, pid = NULL, started_at = ?, last_life_at = ?, last_round_at = NULL, cpu_ms = NULL, beat = NULL, warned = 0 WHERE id = ?", findings, t, t, id);
    touchProject(j.project_id);
    await launchRound(id);
    return;
  }
  finish(id, { reason, code: null, minutes, findings, retried: Number(j.retried), filtered: null });
}

/** The agent stopped or was closed: its jobs are stopped on their hosts, with no note. */
export function cancelSupervised(id: string) {
  const j = get("SELECT state FROM host_jobs WHERE id = ? AND state IN ('starting', 'running')", id);
  if (!j) return;
  inflight.get(id)?.kill('SIGKILL');
  void stop(id, 'cancel', 0);
}

export const isSupervised = (id: string) => !!get("SELECT 1 FROM host_jobs WHERE id = ? AND state IN ('starting', 'running', 'stopping')", id);

/** One pass over every running job (the runner every ROUND_MS; tests call it). Rounds of one job never overlap. */
export async function superviseTick(): Promise<void> {
  const rows = all("SELECT * FROM host_jobs WHERE state = 'running'").filter((j) => !inflight.has(j.id));
  // A job left 'starting' by a restart: its start round was cut off, so it is started again.
  for (const j of all("SELECT id FROM host_jobs WHERE state = 'starting' AND started_at < ?", now() - 2 * ROUND_TIMEOUT_MS)) if (!inflight.has(j.id)) void launchRound(j.id);
  await Promise.all(rows.map((j) => follow(j).catch((err) => console.error('Supervising a host job failed:', err))));
}

/** At boot: a stop cut off by the restart is finished; running jobs are followed again by the tick. */
export function recoverSupervised() {
  for (const j of all("SELECT id FROM host_jobs WHERE state = 'stopping'")) run("UPDATE host_jobs SET state = 'running' WHERE id = ?", j.id);
  run("DELETE FROM host_jobs WHERE state = 'ended' AND ended_at < ?", now() - 7 * 86400_000);
}

let timer: NodeJS.Timeout | null = null;
export function startSupervising() {
  timer ??= setInterval(() => void superviseTick(), ROUND_MS);
  timer.unref();
}
export function stopSupervising() {
  if (timer) clearInterval(timer);
  timer = null;
  for (const c of inflight.values()) c.kill('SIGKILL');
  inflight.clear();
}
