import { readdirSync, readFileSync } from 'node:fs';
import { totalmem } from 'node:os';
import { ENDED, tellAgent } from './hosts.ts';
import { unitCgroupDir, unitCgroupPath } from './memgroups.ts';
import { MEMORY_KILL_NOTE, noteGuardKill } from './oom.ts';
import { addJournal, getAgent } from './store.ts';
import { addTaskMessage, getTask, OPEN_TASK_STATES } from './tasks.ts';

/**
 * Agents' leftover and runaway commands (runner only; Spec: Memory, Disk space).
 *
 * - Whose a process is: OWNER_HELM_AGENT in its environment (hostjobs.ts agentShellEnv: the outermost agent, kept through
 *   testenv.ts and scratch Helms), else HELM_AGENT_ID. Only processes in the runner's unit (helm.service, memgroups.ts) are
 *   read; only those of an agent this Helm knows are ever acted on.
 * - Never touched: the runner, its children (the agents' Claude sessions) and anything under them (a live session's
 *   commands), and Helm's host jobs (HELM_HEARTBEAT in the environment: hostsupervise.ts runs and ends them).
 * - The reaper (every minute): an orphaned process (no longer under the runner) of an agent that was closed, finished or
 *   failed, or of a per-task builder whose task is done or dropped, is killed with everything under it. A live agent's
 *   deliberate background process (a dev server, a watcher) stays while the agent is open, idle included.
 * - The memory guard (every 10 s): when the unit sits at memory.high, or its memory pressure "full" is at PRESSURE_FULL
 *   or more, for HOLD_MS, the agent command using the most RSS + swap is killed if it is over SHARE of the unit's cap.
 *   Its agent is told (MEMORY_KILL_NOTE); for an ended agent, the task's thread. The kernel throttling every agent is
 *   never the steady state.
 * - Each kill is one line in the owning project's journal: what, how big, how long it ran.
 */

export type Proc = {
  pid: number;
  ppid: number;
  /** OWNER_HELM_AGENT, else HELM_AGENT_ID; null when neither. */
  owner: string | null;
  /** A Helm host job's process (HELM_HEARTBEAT set). */
  hostJob: boolean;
  /** RSS + swap, bytes. */
  mem: number;
  /** When it started, ms since the epoch. */
  startedAt: number;
  cmd: string;
};
export type MemState = { current: number; high: number; max: number; fullAvg10: number };

/** How the reaper reads and signals processes and the cgroup (tests replace parts). */
export const reaperIO = {
  /** The processes in the runner's cgroup. */
  list: (): Proc[] => listCgroup(),
  kill: (pid: number): boolean => {
    try {
      process.kill(pid, 'SIGKILL');
      return true;
    } catch {
      return false;
    }
  },
  mem: (): MemState | null => readMem(),
  now: () => Date.now(),
  /** The runner's pid: its descendants are live sessions' processes. */
  self: process.pid,
};

export const reaperLimits = { PRESSURE_FULL: 20, HOLD_MS: 30_000, SHARE: 1 / 3, HIGH_FRACTION: 0.97 };

// ---------- reading /proc ----------

const read = (f: string) => {
  try {
    return readFileSync(f, 'utf8');
  } catch {
    return '';
  }
};
const cgroupOf = (pid: number | 'self') => /(?:^|\n)0::([^\n]*)/.exec(read(`/proc/${pid}/cgroup`))?.[1] ?? null;
let bootMs = 0;
function startedAt(ticks: number): number {
  if (!bootMs) bootMs = Number(/(?:^|\n)btime (\d+)/.exec(read('/proc/stat'))?.[1] ?? 0) * 1000;
  return bootMs + ticks * 10; // USER_HZ is 100 on Linux
}

/** One process, as the reaper sees it; null when it is gone. */
export function readProc(pid: number): Proc | null {
  const stat = read(`/proc/${pid}/stat`);
  if (!stat) return null;
  const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const env = read(`/proc/${pid}/environ`);
  const v = (k: string) => new RegExp(`(?:^|\\0)${k}=([^\\0]+)`).exec(env)?.[1] ?? null;
  const status = read(`/proc/${pid}/status`);
  const kb = (k: string) => Number(new RegExp(`(?:^|\\n)${k}:\\s+(\\d+)`).exec(status)?.[1] ?? 0) * 1024;
  return {
    pid,
    ppid: Number(f[1]),
    owner: v('OWNER_HELM_AGENT') ?? v('HELM_AGENT_ID'),
    hostJob: v('HELM_HEARTBEAT') !== null,
    mem: kb('VmRSS') + kb('VmSwap'),
    startedAt: startedAt(Number(f[19])),
    cmd: read(`/proc/${pid}/cmdline`).split('\0').filter(Boolean).join(' ').slice(0, 200),
  };
}

function listCgroup(): Proc[] {
  const mine = unitCgroupPath();
  if (!mine) return [];
  const out: Proc[] = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    const cg = cgroupOf(pid);
    if (cg === null || !(cg === mine || cg.startsWith(`${mine}/`))) continue;
    const p = readProc(pid);
    if (p) out.push(p);
  }
  return out;
}

function readMem(): MemState | null {
  const dir = unitCgroupDir();
  if (!dir) return null;
  const num = (f: string) => {
    const t = read(`${dir}/${f}`).trim();
    return !t || t === 'max' ? Infinity : Number(t);
  };
  const current = num('memory.current');
  if (!Number.isFinite(current)) return null;
  const full = /(?:^|\n)full avg10=([\d.]+)/.exec(read(`${dir}/memory.pressure`))?.[1];
  return { current, high: num('memory.high'), max: num('memory.max'), fullAvg10: Number(full ?? 0) };
}

// ---------- the trees ----------

type Seen = { byPid: Map<number, Proc>; kids: Map<number, Proc[]> };
function seen(list: Proc[]): Seen {
  const byPid = new Map(list.map((p) => [p.pid, p]));
  const kids = new Map<number, Proc[]>();
  for (const p of list) kids.set(p.ppid, [...(kids.get(p.ppid) ?? []), p]);
  return { byPid, kids };
}

/** Its chain up from the process (itself first), within what was seen. */
function chain(s: Seen, p: Proc): Proc[] {
  const out = [p];
  for (let q = s.byPid.get(p.ppid); q && out.length < 64; q = s.byPid.get(q.ppid)) out.push(q);
  return out;
}

/** Under the runner (a live session's) or part of a host job: never the reaper's. */
function protectedProc(s: Seen, p: Proc): boolean {
  if (p.pid === reaperIO.self) return true;
  return chain(s, p).some((q) => q.hostJob || q.ppid === reaperIO.self);
}

/** The process and everything under it, deepest first. */
function subtree(s: Seen, p: Proc): Proc[] {
  const out: Proc[] = [];
  const walk = (q: Proc, depth: number) => {
    if (depth > 64) return;
    for (const k of s.kids.get(q.pid) ?? []) walk(k, depth + 1);
    out.push(q);
  };
  walk(p, 0);
  return out;
}

const gb = (b: number) => (b >= 1 << 30 ? `${(b / (1 << 30)).toFixed(1)} GB` : `${Math.round(b / (1 << 20))} MB`);
function took(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}
const short = (cmd: string) => (cmd.length > 120 ? `${cmd.slice(0, 117)}...` : cmd) || '(unnamed)';

function killTree(s: Seen, root: Proc): { mem: number; count: number } {
  const tree = subtree(s, root);
  let mem = 0;
  for (const p of tree) {
    mem += p.mem;
    reaperIO.kill(p.pid);
  }
  return { mem, count: tree.length };
}

function journalKill(agent: Record<string, any>, title: string, body: string) {
  try {
    addJournal(agent.project_id, null, 'note', title, body, agent.task_id ?? null);
  } catch (err) {
    console.error('Reaper: journal failed:', (err as Error).message);
  }
}

// ---------- the reaper ----------

/** Why an agent's leftover processes go, or null while they may stay. */
function reapReason(agent: Record<string, any>): string | null {
  if (['closed', 'done', 'error'].includes(String(agent.status))) return `its agent ${agent.name} is ${agent.status === 'error' ? 'stopped by an error' : 'closed'}`;
  if (Number(agent.per_task) && agent.task_id) {
    const t = getTask(String(agent.task_id));
    if (t && !OPEN_TASK_STATES.includes(String(t.state))) return `its task is ${t.state}`;
  }
  return null;
}

export type Reaped = { agentId: string; pid: number; cmd: string; mem: number; count: number; why: string };

/** One round: orphaned trees of ended agents (or of finished tasks' builders) are killed. */
export function reapOnce(): Reaped[] {
  const s = seen(reaperIO.list());
  const doomed = new Map<number, { agent: Record<string, any>; why: string }>();
  for (const p of s.byPid.values()) {
    if (!p.owner || protectedProc(s, p)) continue;
    const agent = getAgent(p.owner);
    const why = agent ? reapReason(agent) : null;
    if (agent && why) doomed.set(p.pid, { agent, why });
  }
  const out: Reaped[] = [];
  for (const [pid, d] of doomed) {
    // Roots only: what is under one goes with it.
    if (doomed.has(s.byPid.get(pid)!.ppid)) continue;
    const root = s.byPid.get(pid)!;
    const { mem, count } = killTree(s, root);
    out.push({ agentId: d.agent.id, pid, cmd: root.cmd, mem, count, why: d.why });
    journalKill(
      d.agent,
      `Helm stopped a leftover process of ${d.agent.name}: ${short(root.cmd)}`,
      `It outlived its agent (${d.why}). ${gb(mem)} in ${count} process${count === 1 ? '' : 'es'}, running ${took(reaperIO.now() - root.startedAt)} (pid ${pid}).`,
    );
  }
  return out;
}

// ---------- the memory guard ----------

let pressedSince: number | null = null;

/** The unit is being throttled: at its memory.high, or memory pressure "full" at the threshold. */
function pressed(m: MemState): boolean {
  return (Number.isFinite(m.high) && m.current >= m.high * reaperLimits.HIGH_FRACTION) || m.fullAvg10 >= reaperLimits.PRESSURE_FULL;
}

export type GuardKill = { agentId: string; pid: number; cmd: string; mem: number; share: number };

/** One sample: after HOLD_MS of throttling, the largest agent command over its share is killed. */
export function guardOnce(): GuardKill | null {
  const m = reaperIO.mem();
  const now = reaperIO.now();
  if (!m || !pressed(m)) {
    pressedSince = null;
    return null;
  }
  pressedSince ??= now;
  if (now - pressedSince < reaperLimits.HOLD_MS) return null;
  const cap = Number.isFinite(m.max) ? m.max : Number.isFinite(m.high) ? m.high : totalmem();
  const share = cap * reaperLimits.SHARE;
  const s = seen(reaperIO.list());
  // Each agent command (the top of a chain of one agent's processes below its Claude session, or an orphan's top) and
  // what it holds with everything under it.
  let best: { root: Proc; mem: number; agent: Record<string, any> } | null = null;
  const roots = new Set<number>();
  for (const p of s.byPid.values()) {
    if (!p.owner || p.pid === reaperIO.self || p.ppid === reaperIO.self) continue;
    let root = p;
    for (let q = s.byPid.get(root.ppid); q && q.owner === p.owner && q.pid !== reaperIO.self && q.ppid !== reaperIO.self; q = s.byPid.get(root.ppid)) root = q;
    roots.add(root.pid);
  }
  for (const pid of roots) {
    const root = s.byPid.get(pid)!;
    const agent = getAgent(String(root.owner));
    if (!agent) continue;
    const mem = subtree(s, root).reduce((n, q) => n + q.mem, 0);
    if (!best || mem > best.mem) best = { root, mem, agent };
  }
  if (!best || best.mem <= share) return null;
  const { root, mem, agent } = best;
  killTree(s, root);
  noteGuardKill();
  pressedSince = null;
  const what = `\`${short(root.cmd)}\` (pid ${root.pid}, ${gb(mem)}, running ${took(now - root.startedAt)})`;
  const text = `Helm killed ${what}: Helm's memory ran out (the unit sat at its limit, throttling every agent) and it was the largest command, over a third of the cap. ${MEMORY_KILL_NOTE}`;
  if (!ENDED.includes(String(agent.status))) tellAgent(agent.id, `<helm-note kind="memory">${text}</helm-note>`);
  else {
    const t = agent.task_id ? getTask(String(agent.task_id)) : undefined;
    if (t) addTaskMessage(t, { author: 'system', name: 'Helm' }, text);
  }
  journalKill(agent, `Helm killed ${agent.name}'s command for memory: ${short(root.cmd)}`, `${gb(mem)} of a ${gb(cap)} cap, running ${took(now - root.startedAt)} (pid ${root.pid}). Helm's memory sat at its limit, throttling every agent.`);
  return { agentId: agent.id, pid: root.pid, cmd: root.cmd, mem, share };
}

// ---------- timers ----------

let timers: NodeJS.Timeout[] = [];
const safe = (what: string, fn: () => unknown) => () => {
  try {
    fn();
  } catch (err) {
    console.error(`${what}:`, (err as Error).message);
  }
};

/**
 * Only in a systemd service's cgroup (helm.service): a Helm run from a terminal, a test or a scratch server (NODE_ENV
 * test, HELM_TRIAL) shares its cgroup with the user's own programs and leaves them alone.
 */
export function startReaper() {
  if (process.platform !== 'linux' || process.env.NODE_ENV === 'test' || process.env.HELM_TRIAL) return;
  if (!/\.service$/.test(unitCgroupPath() ?? '')) return;
  timers = [setInterval(safe('Reaper', reapOnce), 60_000), setInterval(safe('Memory guard', guardOnce), 10_000)];
  for (const t of timers) t.unref();
}
export function stopReaper() {
  for (const t of timers) clearInterval(t);
  timers = [];
}
