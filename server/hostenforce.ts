import { readFileSync } from 'node:fs';
import { all, db, get, newId, now, run } from './db.ts';
import type { Row } from './db.ts';
import { claimHost, DESKTOP_PROCS, endLease, ENDED, freeElsewhere, getHost, hostResources, localHost, onEnforce, resourceLabel, tellAgent } from './hosts.ts';
import type { HostStats } from './hoststats.ts';
import { onJobGpu, signalJob } from './hostsupervise.ts';
import { queueRuleApplied, queueRuleFor } from './rulestore.ts';
import { getAgent, touchProject } from './store.ts';

/**
 * GPU leases, enforced by what runs, not by what commands look like. Every host stats round lists the processes on the
 * GPU (hoststats.ts gpu_procs); a supervised job's round says whether its tree is on the GPU (hostsupervise.ts).
 *
 * - Whose a process is: here, the first of it and its ancestors whose environment carries HELM_AGENT_ID of a live
 *   agent (runtime.ts sets it on every agent's process, so its shells and their children inherit it), or whose pid is
 *   a supervised job's; on another host, the supervised job's agent. Anything else (the user's own programs, desktop
 *   processes, ended agents) is never claimed or paused.
 * - An agent's process on the GPU while the agent holds no GPU lease there: free, Helm takes the lease for it (an auto
 *   claim, renewed while the process runs, ended when it is gone) and tells the agent once. Taken, the process is
 *   paused (SIGSTOP here; the job's tree on a Unix host) and the agent queued; when the queue grants the lease it is
 *   resumed (SIGCONT) and the agent told. Where Helm cannot pause (Windows, or the agent would hold-and-wait), it tells.
 * - The programs of a project seen on a GPU here are remembered (gpu_programs): jobGate then claims the GPU up front
 *   when one is run again. Only those programs: an agent that used the GPU once is not gated for everything after.
 *
 * State: gpu_enforced, one row per process (pid:N) or job (job:ID) Helm acted on.
 */

db.exec(`
CREATE TABLE IF NOT EXISTS gpu_enforced (
  host_id TEXT NOT NULL,
  key TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL,
  claim_id TEXT,
  at INTEGER NOT NULL,
  PRIMARY KEY (host_id, key)
);
CREATE TABLE IF NOT EXISTS gpu_programs (
  project_id TEXT NOT NULL,
  host_id TEXT NOT NULL,
  name TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (project_id, host_id, name)
);
`);

const GPU = 'gpu';
const RENEW_MS = 30 * 60_000;

// ---------- whose a process is (this machine) ----------

/** How Helm reads and signals processes here (tests may replace it). */
export type Procs = { parent: (pid: number) => number | null; agentVar: (pid: number) => string | null; signal: (pid: number, sig: 'SIGSTOP' | 'SIGCONT') => boolean; alive: (pid: number) => boolean };
const linuxProcs: Procs = {
  parent: (pid) => {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      return Number.isFinite(ppid) && ppid > 0 ? ppid : null;
    } catch {
      return null;
    }
  },
  agentVar: (pid) => {
    try {
      const env = readFileSync(`/proc/${pid}/environ`, 'utf8');
      return /(?:^|\0)HELM_AGENT_ID=([^\0]+)/.exec(env)?.[1] ?? null;
    } catch {
      return null;
    }
  },
  signal: (pid, sig) => {
    try {
      process.kill(pid, sig);
      return true;
    } catch {
      return false;
    }
  },
  alive: (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  },
};
let procs = linuxProcs;
export const setProcs = (p: Procs) => {
  procs = p;
};

const live = (agentId: string | null | undefined) => {
  const a = agentId ? getAgent(agentId) : undefined;
  return a && !ENDED.includes(a.status) ? a : undefined;
};

/** The live agent a process here belongs to, or null: the user's own, a desktop process, an ended agent's. */
export function localOwner(pid: number): string | null {
  const jobs = new Map(all("SELECT pid, agent_id FROM host_jobs WHERE host_id = ? AND state IN ('starting', 'running', 'stopping') AND pid IS NOT NULL", localHost().id).map((j) => [Number(j.pid), String(j.agent_id)]));
  let p: number | null = pid;
  for (let i = 0; p && p > 1 && i < 64; i++) {
    const job = jobs.get(p);
    if (job && live(job)) return job;
    const id = procs.agentVar(p);
    if (id && live(id)) return id;
    p = procs.parent(p);
  }
  return null;
}

// ---------- acting on what is seen ----------

const heldClaim = (agentId: string, hostId: string) => get('SELECT * FROM host_claims WHERE agent_id = ? AND host_id = ? AND resource = ?', agentId, hostId, GPU);
const row = (hostId: string, key: string) => get('SELECT * FROM gpu_enforced WHERE host_id = ? AND key = ?', hostId, key);
function save(hostId: string, key: string, agentId: string, name: string, state: string, claimId: string | null) {
  run('INSERT OR REPLACE INTO gpu_enforced (host_id, key, agent_id, name, state, claim_id, at) VALUES (?,?,?,?,?,?,?)', hostId, key, agentId, name, state, claimId, now());
}

type Pause = (sig: 'STOP' | 'CONT') => boolean | Promise<boolean>;
const note = (text: string) => `<helm-note kind="host">${text}</helm-note>`;

/**
 * One agent's process or job on a host's GPU this round: covered by its lease (renewed), given the lease when free,
 * or paused and queued when taken. Returns the row's state: running, paused, refused (told only), or null (not acted on).
 */
function observe(host: Row, agentId: string, key: string, name: string, pause: Pause, from: { program?: string; command?: string } = {}): string | null {
  const agent = live(agentId);
  const was = row(host.id, key);
  if (!agent) {
    // An ended agent's process: resumed if Helm paused it, then left alone like the user's own.
    if (was?.state === 'paused') void pause('CONT');
    if (was) run('DELETE FROM gpu_enforced WHERE host_id = ? AND key = ?', host.id, key);
    return null;
  }
  const label = resourceLabel(host.name, GPU);
  const mine = heldClaim(agent.id, host.id);
  if (mine) {
    // Its process runs on the GPU: the lease stays as long as it does.
    run('UPDATE host_claims SET expires_at = MAX(COALESCE(expires_at, 0), ?), idle_since = NULL WHERE id = ?', now() + Math.max(Number(mine.lease_ms ?? 0), RENEW_MS), mine.id);
    if (was?.state === 'paused') {
      void pause('CONT');
      tellAgent(agent.id, note(`Your turn on ${label}: Helm resumed ${name}, which it had paused while the GPU was taken. The lease stays yours while it runs.`));
    }
    save(host.id, key, agent.id, name, 'running', was?.claim_id ?? (Number(mine.auto) ? String(mine.id) : null));
    return 'running';
  }
  if (was?.state === 'paused' && get('SELECT 1 FROM resource_queue WHERE agent_id = ? AND host_id = ? AND resource = ?', agent.id, host.id, GPU)) return 'paused';
  const res = claimHost(agent.id, host.id, `GPU: ${name}`, false, { resource: GPU, auto: true });
  // A command the agent marked HELM_RESOURCE=none that is on the GPU anyway: the mark is logged as wrong.
  const lied = !was && markCaught(agent.id, name, from) ? ` You marked it HELM_RESOURCE=none, but it uses the GPU: Helm logged that mark as wrong, and the user sees it. Mark only commands that never touch the GPU.` : '';
  if ('error' in res) {
    if (was?.state !== 'refused') tellAgent(agent.id, note(`${name}, yours, uses ${label} without its lease, and Helm could not give you the lease: ${res.error}${lied}`));
    save(host.id, key, agent.id, name, 'refused', null);
    return 'refused';
  }
  if (!res.queued) {
    const claim = heldClaim(agent.id, host.id);
    tellAgent(agent.id, note(`${name}, yours, runs on ${label} and you held no lease for it, so Helm took the GPU lease for you: it stays yours while the process runs and ends when it is gone. Next time claim it first (claim_host resource gpu, or HELM_RESOURCE=gpu before the command).${lied}`));
    save(host.id, key, agent.id, name, 'running', claim ? String(claim.id) : null);
    return 'running';
  }
  // Taken: paused until the queue grants it.
  run("UPDATE resource_queue SET activity = ? WHERE agent_id = ? AND host_id = ? AND resource = ?", `GPU: ${name} (paused by Helm)`, agent.id, host.id, GPU);
  const holder = get('SELECT a.name, p.name AS project FROM host_claims c JOIN agents a ON a.id = c.agent_id JOIN projects p ON p.id = c.project_id WHERE c.host_id = ? AND c.resource = ? ORDER BY c.created_at LIMIT 1', host.id, GPU);
  const by = holder ? ` by "${holder.name}" of ${holder.project}` : '';
  const done = pause('STOP');
  const free = freeElsewhere(agent.project_id, host.id, GPU);
  const told = (ok: boolean) =>
    tellAgent(
      agent.id,
      note(
        (ok
          ? `${name}, yours, started on ${label} while it is held${by} and you had no lease, so Helm paused it (SIGSTOP) and queued you. It resumes by itself when your turn comes and you are told then: do not restart it. If you no longer need it, stop it yourself.`
          : `${name}, yours, runs on ${label} while it is held${by} and you have no lease. Helm could not pause it here, so stop it now; you are queued for the GPU and told when your turn comes.`) +
          lied +
          free,
      ),
    );
  if (typeof done === 'boolean') told(done);
  else void done.then(told);
  save(host.id, key, agent.id, name, 'paused', null);
  touchProject(agent.project_id);
  return 'paused';
}

/** Rows of a host (of one kind of key) whose process or job is gone: forgotten, and a lease Helm took for it ended. */
function forget(hostId: string, prefix: string, seen: Set<string>) {
  for (const r of all('SELECT * FROM gpu_enforced WHERE host_id = ? AND key LIKE ?', hostId, `${prefix}%`)) {
    if (seen.has(r.key)) continue;
    run('DELETE FROM gpu_enforced WHERE host_id = ? AND key = ?', hostId, r.key);
    if (r.state === 'paused') unqueueIfIdle(r.agent_id, hostId);
    if (!r.claim_id || get('SELECT 1 FROM gpu_enforced WHERE claim_id = ?', r.claim_id)) continue;
    const c = get('SELECT * FROM host_claims WHERE id = ? AND auto = 1', r.claim_id);
    if (c) endLease(String(c.id));
  }
}

/** A paused process ended while its agent waited for the GPU: the agent leaves that queue unless something else waits in it. */
function unqueueIfIdle(agentId: string, hostId: string) {
  if (get("SELECT 1 FROM gpu_enforced WHERE agent_id = ? AND host_id = ? AND state = 'paused'", agentId, hostId)) return;
  if (get("SELECT 1 FROM parked_commands WHERE agent_id = ? AND host_id = ? AND resource = ? AND state = 'parked'", agentId, hostId, GPU)) return;
  run('DELETE FROM resource_queue WHERE agent_id = ? AND host_id = ? AND resource = ? AND auto = 1', agentId, hostId, GPU);
}

/** This machine's stats round: each agent's process on the GPU checked against its lease. */
export function enforceLocal(hostId: string, stats: HostStats | null | undefined) {
  const host = getHost(hostId);
  if (!host?.is_local || !hostResources(hostId).some((r) => r.name === GPU)) return;
  const seen = new Set<string>();
  for (const p of stats?.gpu_procs ?? []) {
    if (DESKTOP_PROCS.test(p.name)) continue;
    const key = `pid:${p.pid}`;
    const owner = localOwner(p.pid);
    if (!owner) {
      // Not (or no longer) an agent's: if Helm paused it, it is resumed and left alone.
      const was = row(hostId, key);
      if (was?.state === 'paused') procs.signal(p.pid, 'SIGCONT');
      continue;
    }
    seen.add(key);
    const agent = live(owner);
    if (agent) gpuProgramSeen(agent.project_id, hostId, p.name);
    observe(host, owner, key, `${p.name} (pid ${p.pid})`, (sig) => procs.signal(p.pid, sig === 'STOP' ? 'SIGSTOP' : 'SIGCONT'), { program: p.name });
  }
  forget(hostId, 'pid:', seen);
  // Jobs that ended since their last round.
  const running = new Set(all("SELECT id FROM host_jobs WHERE state IN ('starting', 'running', 'stopping')").map((j) => `job:${j.id}`));
  for (const h of all("SELECT DISTINCT host_id FROM gpu_enforced WHERE key LIKE 'job:%'")) forget(h.host_id, 'job:', running);
}

/** A supervised job's round: on the GPU, its agent must hold the lease there. True while Helm holds it paused. */
export function enforceJob(job: Row, host: Row, onGpu: boolean): boolean {
  const key = `job:${job.id}`;
  if (!onGpu) {
    const was = row(host.id, key);
    return was?.state === 'paused';
  }
  if (!hostResources(host.id).some((r) => r.name === GPU)) return false;
  const label = String(get('SELECT label FROM running_commands WHERE id = ?', job.id)?.label || String(job.command).slice(0, 60));
  const state = observe(host, String(job.agent_id), key, `the job "${label}"`, (sig) => signalJob(job.id, sig), { command: String(job.command ?? '') });
  // Bind the lease to the job's command when it has none, so it is renewed while the job runs and ends with it.
  const r = row(host.id, key);
  if (r?.claim_id) run('UPDATE running_commands SET claim_id = ? WHERE id = ? AND claim_id IS NULL AND ended_at IS NULL', r.claim_id, job.id);
  return state === 'paused';
}

/** The queue granted a GPU lease: what Helm paused for that agent there resumes. True when there was something. */
export function resumeGranted(agentId: string, hostId: string, resource: string, claimId: string): boolean {
  if (resource !== GPU) return false;
  const rows = all("SELECT * FROM gpu_enforced WHERE agent_id = ? AND host_id = ? AND state = 'paused'", agentId, hostId);
  if (!rows.length) return false;
  const host = getHost(hostId);
  for (const r of rows) {
    const pid = /^pid:(\d+)$/.exec(r.key)?.[1];
    if (pid) procs.signal(Number(pid), 'SIGCONT');
    else void signalJob(r.key.slice(4), 'CONT');
    run("UPDATE gpu_enforced SET state = 'running', claim_id = ?, at = ? WHERE host_id = ? AND key = ?", claimId, now(), hostId, r.key);
    if (!pid) run('UPDATE running_commands SET claim_id = ? WHERE id = ? AND claim_id IS NULL AND ended_at IS NULL', claimId, r.key.slice(4));
  }
  tellAgent(agentId, note(`Your turn on ${resourceLabel(host?.name ?? 'the host', GPU)}: Helm resumed ${rows.map((r) => r.name).join(', ')}, which it had paused while the GPU was taken. The lease stays yours while it runs.`));
  return true;
}

onEnforce({ stats: enforceLocal, granted: resumeGranted });
onJobGpu(enforceJob);

// ---------- what jobGate claims up front ----------

/**
 * The simple commands a command runs, split the way the shell would: each one's program (after variable settings and
 * wrappers like env, time, nice, timeout), its arguments and the variables it sets. Quoted text and heredoc bodies are
 * data, not commands: `ssh host 'a; b'` runs ssh, `cat > f <<EOF ... EOF` runs cat.
 */
export type Simple = { program: string; args: string[]; vars: string[] };
const WRAPPERS = new Set(['env', 'exec', 'time', 'nice', 'nohup', 'sudo', 'timeout', 'stdbuf', 'command', 'builtin', 'xvfb-run']);
const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', 'for', 'case', 'esac', 'in', '!', 'function', 'select']);
export function simpleCommands(command: string): Simple[] {
  const c = withoutHeredocs(String(command ?? ''));
  const segs: string[][] = [];
  let words: string[] = [];
  let w = '';
  let has = false;
  const word = () => {
    if (has) words.push(w);
    w = '';
    has = false;
  };
  const seg = () => {
    word();
    if (words.length) segs.push(words);
    words = [];
  };
  for (let i = 0; i < c.length; i++) {
    const ch = c[i];
    if (ch === "'") {
      const e = c.indexOf("'", i + 1);
      w += c.slice(i + 1, e < 0 ? c.length : e);
      has = true;
      i = e < 0 ? c.length : e;
    } else if (ch === '"') {
      let j = i + 1;
      while (j < c.length && c[j] !== '"') {
        if (c[j] === '\\' && j + 1 < c.length) j++;
        w += c[j++];
      }
      has = true;
      i = j;
    } else if (ch === '\\' && i + 1 < c.length) {
      if (c[i + 1] !== '\n') {
        w += c[i + 1];
        has = true;
      }
      i++;
    } else if (ch === '#' && !has && (i === 0 || /[\s;&|(]/.test(c[i - 1]))) {
      while (i + 1 < c.length && c[i + 1] !== '\n') i++;
    } else if (/[;&|\n(){}`]/.test(ch) || (ch === '$' && c[i + 1] === '(')) {
      if (ch === '$') i++;
      seg();
    } else if (ch === '>' || ch === '<') {
      // A redirection: its operator and target are not words of the command.
      word();
      let j = i;
      while (j < c.length && /[<>&|0-9-]/.test(c[j])) j++;
      while (j < c.length && /[ \t]/.test(c[j])) j++;
      while (j < c.length && !/[\s;&|()<>]/.test(c[j])) j++;
      i = j - 1;
    } else if (/\s/.test(ch)) word();
    else if (/[0-9]/.test(ch) && !has && (c[i + 1] === '>' || c[i + 1] === '<')) continue;
    else {
      w += ch;
      has = true;
    }
  }
  seg();
  const out: Simple[] = [];
  for (const ws of segs) {
    let k = 0;
    const vars: string[] = [];
    for (;;) {
      while (k < ws.length && KEYWORDS.has(ws[k])) k++;
      while (k < ws.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(ws[k])) vars.push(ws[k++]);
      if (k < ws.length && WRAPPERS.has(ws[k])) {
        const wrapper = ws[k++];
        // The wrapper's options (and the duration timeout takes) come before the program.
        while (k < ws.length && ws[k].startsWith('-')) k += /^-[unskioe]$/.test(ws[k]) && k + 1 < ws.length ? 2 : 1;
        if (wrapper === 'timeout' && k < ws.length && /^\d/.test(ws[k])) k++;
        continue;
      }
      break;
    }
    if (k < ws.length) out.push({ program: ws[k], args: ws.slice(k + 1), vars });
  }
  return out;
}

/** A command without its heredoc bodies (the lines between `<<WORD` and WORD). */
export function withoutHeredocs(command: string): string {
  const out: string[] = [];
  const pending: string[] = [];
  for (const line of String(command ?? '').split('\n')) {
    if (pending.length) {
      if (line.replace(/^\t+/, '').trimEnd() === pending[0]) pending.shift();
      continue;
    }
    out.push(line);
    for (const m of line.matchAll(/(?<!<)<<(?!<)-?\s*(['"]?)([A-Za-z_][\w.-]*)\1/g)) pending.push(m[2]);
  }
  return out.join('\n');
}

const base = (p: string) => p.replace(/\/+$/, '').split('/').pop() ?? p;

/**
 * Programs that never drive the GPU themselves: file, text, git and shell commands, ssh (the far host's own lease
 * applies there), interpreters and build tools on their own, and GPU queries. Seen on the GPU, they are not remembered.
 */
const PLAIN = new Set(
  ('cd pwd ls cat bat head tail less more cp mv rm rmdir mkdir touch ln chmod chown stat file find fd rg grep egrep fgrep ag sed awk gawk cut tr sort ' +
    'uniq wc diff cmp patch tee xargs echo printf true false test [ [[ jq yq git gh ssh scp rsync sftp tar gzip gunzip zstd xz zip unzip du df date sleep ' +
    'which type basename dirname realpath readlink export set unset source . mktemp ps kill pgrep pkill free uptime whoami hostname sha256sum md5sum ' +
    'base64 column nl fold paste comm join split tac rev seq yes read local return exit wait trap curl wget nvidia-smi rocm-smi lspci glxinfo vulkaninfo ' +
    'clinfo bash sh zsh fish dash python python3 node npm npx pnpm yarn deno bun perl ruby cargo rustc make cmake ninja nix tsc eslint prettier').split(' '),
);

/** Programs that change files, and git's subcommands that do. */
const EDITS = new Set('cp mv rm rmdir touch ln chmod chown patch truncate install tee dd'.split(' '));
const GIT_EDITS = new Set('add commit checkout switch restore reset merge rebase cherry-pick apply am stash rm mv pull clean revert tag worktree'.split(' '));

/**
 * Whether a command changes files: a program that edits (cp, mv, rm, sed -i, tee, a git commit...), or a redirection
 * into a file other than a descriptor, a device or a scratch file in /tmp. Helm never runs one later, on files that
 * may have moved on since.
 */
export function editsFiles(command: string): boolean {
  const c = withoutHeredocs(String(command ?? ''));
  for (const s of simpleCommands(c)) {
    const p = base(s.program);
    if (EDITS.has(p)) return true;
    if ((p === 'sed' || p === 'perl') && s.args.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith('--in-place'))) return true;
    if (p === 'git' && GIT_EDITS.has(s.args.find((a) => !a.startsWith('-')) ?? '')) return true;
  }
  const bare = c.replace(/'[^']*'/g, "''").replace(/"(?:\\.|[^"\\])*"/g, '""');
  for (const m of bare.matchAll(/(?<![<>&-])>>?\|?\s*([^\s;&|()<>]+)/g)) {
    const t = m[1];
    if (t.startsWith('&') || t.startsWith('/dev/') || t.startsWith('/tmp/')) continue;
    return true;
  }
  return false;
}

/** Environment settings that pick or drive a GPU. */
const GPU_ENV = /^(CUDA_[A-Z_]+|NVIDIA_VISIBLE_DEVICES|__NV_PRIME_RENDER_OFFLOAD|__GLX_VENDOR_LIBRARY_NAME|DRI_PRIME|WGPU_[A-Z_]+|VK_ICD_FILENAMES|VK_DRIVER_FILES|MESA_VK_DEVICE_SELECT|HIP_VISIBLE_DEVICES|ROCR_VISIBLE_DEVICES)=/;

/** A program of a project's agent was seen on a host's GPU: jobGate claims the GPU up front when it is run there again. */
export function gpuProgramSeen(projectId: string, hostId: string, name: string) {
  const n = base(String(name ?? '').trim());
  if (!n || PLAIN.has(n) || DESKTOP_PROCS.test(n)) return;
  run('INSERT OR REPLACE INTO gpu_programs (project_id, host_id, name, at) VALUES (?,?,?,?)', projectId, hostId, n, now());
}
const seenPrograms = (projectId: string, hostId: string) => all('SELECT name FROM gpu_programs WHERE project_id = ? AND host_id = ?', projectId, hostId).map((r) => String(r.name));

/** A process name as Linux keeps it (cut to 15 characters) matches the program it came from. */
const sameProgram = (program: string, seen: string) => program === seen || (seen.length >= 15 && program.startsWith(seen));

/**
 * jobGate: whether a command is a known GPU launch on this machine, so it holds the GPU lease up front: the project's
 * gpu patterns (Setup › Rules), a program of the project seen on this GPU before (by name; `cargo run`/`cargo bench`
 * once the project has one), or a program run with a GPU setting (CUDA_VISIBLE_DEVICES=0 ./bench). Never a part the
 * project's light patterns match, never by words in the command, never for file, text, git or ssh commands, never for
 * another host, and never because the task used the GPU before. Anything else that turns out to use the GPU is caught
 * by observation (enforceLocal): leased, or paused and queued.
 */
export function wantsGpu(command: string, hostId: string, projectId: string): boolean {
  if (!getHost(hostId)?.is_local || !hostResources(hostId).some((r) => r.name === GPU)) return false;
  const seen = seenPrograms(projectId, hostId);
  let light = null;
  for (const s of simpleCommands(command)) {
    const p = base(s.program);
    const rule = queueRuleFor(projectId, s.program, s.args);
    if (rule?.kind === 'light') {
      light = rule;
      continue;
    }
    if (rule?.kind === 'gpu') {
      queueRuleApplied(projectId, rule);
      return true;
    }
    const gpuVar = s.vars.some((v) => GPU_ENV.test(v));
    if (p === 'cargo') {
      const sub = s.args.find((a) => !a.startsWith('-') && !a.startsWith('+'));
      if ((sub === 'run' || sub === 'bench') && (seen.length > 0 || gpuVar)) return true;
      continue;
    }
    if (PLAIN.has(p)) continue;
    if (gpuVar || seen.some((n) => sameProgram(p, n))) return true;
  }
  if (light) queueRuleApplied(projectId, light);
  return false;
}

/** Shell steps that are never the work itself (a `cd` before the real command). */
const STEPS = new Set('cd pwd echo printf export set unset true false : test [ source . sleep'.split(' '));

/**
 * jobGate: the project's light rule that frees this command from up-front claims (no GPU, no heavy slot): every part
 * of it is matched by a light pattern or is a plain shell step, and one part is matched. null otherwise.
 */
export function lightRule(command: string, projectId: string) {
  let hit = null;
  for (const s of simpleCommands(command)) {
    const rule = queueRuleFor(projectId, s.program, s.args);
    if (rule?.kind === 'light') hit = rule;
    else if (!STEPS.has(base(s.program))) return null;
  }
  return hit;
}

// ---------- the no-GPU marker ----------

/** How long a HELM_RESOURCE=none mark is matched against what turns up on the GPU. */
const MARK_MS = 6 * 3600_000;

/** An agent ran a command marked HELM_RESOURCE=none: logged (Setup › Rules shows each). */
export function noteNoGpuMark(agent: Row, command: string) {
  run('INSERT INTO gpu_marks (id, project_id, agent_id, task_id, command, at) VALUES (?,?,?,?,?,?)', newId('mark'), agent.project_id, agent.id, agent.task_id ?? null, command.slice(0, 2000), now());
  run('DELETE FROM gpu_marks WHERE project_id = ? AND id NOT IN (SELECT id FROM gpu_marks WHERE project_id = ? ORDER BY at DESC LIMIT 200)', agent.project_id, agent.project_id);
  touchProject(agent.project_id);
}

/**
 * Something of the agent's is on the GPU: the newest recent mark of its whose command runs that program (or is that
 * job's command) is caught as wrong. True when one was.
 */
function markCaught(agentId: string, name: string, from: { program?: string; command?: string }): boolean {
  const marks = all('SELECT * FROM gpu_marks WHERE agent_id = ? AND at > ? AND caught_at IS NULL ORDER BY at DESC', agentId, now() - MARK_MS);
  const prog = from.program ? base(from.program) : '';
  const m = marks.find((r) => (from.command && r.command === from.command) || (prog && simpleCommands(r.command).some((s) => sameProgram(base(s.program), prog))));
  if (!m) return false;
  run('UPDATE gpu_marks SET caught_at = ?, caught_name = ? WHERE id = ?', now(), name.slice(0, 200), m.id);
  const a = getAgent(agentId);
  if (a) touchProject(a.project_id);
  return true;
}
