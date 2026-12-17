import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The runner's memory kept apart from its agents' (cgroup v2, a delegated unit: services.helm sets Delegate=memory).
 *
 * Agents' builds and tests run in the runner's unit, under its memory cap. At the cap the kernel reclaims from the whole
 * unit, the runner's own heap and database pages included: the runner was swapped out and stopped for minutes at a
 * time, and messages to agents waited that long to be picked up. So at start the runner splits its unit in two:
 *
 *   <unit>/runner  the runner alone, with memory.low (HELM_RUNNER_MEMORY_LOW, default 2G): reclaim takes from it last
 *   <unit>/agents  everything it starts: agents' Claude processes and whatever they run
 *
 * A child starts in the runner's group (it forks from it). Agents' Claude processes move as they are spawned
 * (runtime.ts, through oom.ts agentSpawnOptions); a sweep every SWEEP_MS moves anything else (a git or du the runner
 * ran, a browser). The unit's cap still covers both. Without a delegated cgroup (a checkout, macOS, an older module)
 * nothing changes.
 */

const SWEEP_MS = 500;
const DEFAULT_LOW = 2 * 1024 ** 3;

type State = { unit: string; unitPath: string; runner: string; agents: string };
let state: State | null = null;
let sweeper: ReturnType<typeof setInterval> | null = null;

const ROOT = '/sys/fs/cgroup';

/** This process's cgroup (cgroup v2) as /proc/self/cgroup names it ("/system.slice/helm.service"), or null. */
export function ownCgroupPath(): string | null {
  try {
    const line = readFileSync('/proc/self/cgroup', 'utf8').split('\n').find((l) => l.startsWith('0::'));
    return line ? line.slice(3).trim() : null;
  } catch {
    return null;
  }
}

/** This process's cgroup folder, or null. */
export function ownCgroupDir(): string | null {
  const p = ownCgroupPath();
  return p === null ? null : join(ROOT, p);
}

/** The unit's cgroup path: the runner's own, or its parent once the runner has moved into <unit>/runner. */
export function unitCgroupPath(): string | null {
  return state?.unitPath ?? ownCgroupPath();
}

/** The unit's cgroup folder (see unitCgroupPath). */
export function unitCgroupDir(): string | null {
  return state?.unit ?? ownCgroupDir();
}

/** "2G", "512M", "1073741824": bytes, or null when not a size. */
export function parseSize(s: string | undefined): number | null {
  const m = /^\s*(\d+(?:\.\d+)?)\s*([KMGT]?)i?B?\s*$/i.exec(s ?? '');
  if (!m) return null;
  const pow = { '': 0, K: 1, M: 2, G: 3, T: 4 }[m[2].toUpperCase() as '' | 'K' | 'M' | 'G' | 'T'];
  return Math.round(Number(m[1]) * 1024 ** pow);
}

const pidsIn = (dir: string): number[] =>
  readFileSync(join(dir, 'cgroup.procs'), 'utf8')
    .split('\n')
    .map(Number)
    .filter((n) => n > 0);

/** Move `pid` into `dir`; false when it cannot (gone already, no permission). */
function move(dir: string, pid: number): boolean {
  try {
    writeFileSync(join(dir, 'cgroup.procs'), String(pid));
    return true;
  } catch {
    return false;
  }
}

/**
 * Split the unit (see above). `unit` is the folder the runner runs in (its own cgroup at start). Returns why not, or
 * null once done. Call before any agent starts. Idempotent: a second call keeps the first split.
 */
export function setupMemoryGroups(opts: { unit?: string | null; self?: number; low?: number } = {}): string | null {
  if (state) return null;
  if (process.platform !== 'linux') return 'not Linux';
  const unitPath = opts.unit === undefined ? ownCgroupPath() : opts.unit;
  if (!unitPath) return 'no cgroup v2';
  const unit = opts.unit === undefined ? join(ROOT, unitPath) : unitPath;
  const self = opts.self ?? process.pid;
  const low = opts.low ?? parseSize(process.env.HELM_RUNNER_MEMORY_LOW) ?? DEFAULT_LOW;
  try {
    const controllers = readFileSync(join(unit, 'cgroup.controllers'), 'utf8').split(/\s+/);
    if (!controllers.includes('memory')) return 'the memory controller is not delegated to the unit';
    const runner = join(unit, 'runner');
    const agents = join(unit, 'agents');
    for (const d of [runner, agents]) if (!existsSync(d)) mkdirSync(d);
    // A cgroup with processes cannot hand controllers to its children: every process leaves the unit's own folder
    // first, the runner into runner/, anything else (a start script still waiting) into agents/.
    if (!move(runner, self)) return `cannot move the runner into ${runner}`;
    for (const pid of pidsIn(unit)) if (pid !== self) move(agents, pid);
    writeFileSync(join(unit, 'cgroup.subtree_control'), '+memory');
    writeFileSync(join(runner, 'memory.low'), String(low));
    state = { unit, unitPath, runner, agents };
    return null;
  } catch (err) {
    return String((err as Error)?.message ?? err);
  }
}

/** Move a process the runner started into the agents' group (no-op without the split). */
export function intoAgents(pid: number | undefined): boolean {
  return !!(state && pid && move(state.agents, pid));
}

/** Everything in the runner's group but the runner itself moves to the agents' group. Returns how many moved. */
export function sweepRunnerGroup(self = process.pid): number {
  if (!state) return 0;
  let moved = 0;
  try {
    for (const pid of pidsIn(state.runner)) if (pid !== self && move(state.agents, pid)) moved++;
  } catch {}
  return moved;
}

/**
 * Split the unit and keep the runner's group to the runner. Logs the outcome once. Only in a systemd service's cgroup
 * (helm.service, which the module delegates): a Helm run from a terminal, a test or a scratch server (NODE_ENV test,
 * HELM_TRIAL) shares its cgroup with the user's own programs and leaves it alone. HELM_MEMGROUPS=1 overrides (checks).
 */
export function startMemoryGroups() {
  const forced = process.env.HELM_MEMGROUPS === '1';
  if (!forced && (process.env.NODE_ENV === 'test' || process.env.HELM_TRIAL || !/\.service$/.test(ownCgroupPath() ?? ''))) return;
  const why = setupMemoryGroups();
  if (why) {
    console.log(`Memory: runner not protected from agents' memory use (${why}).`);
    return;
  }
  console.log(`Memory: runner in ${state!.runner} (protected), agents in ${state!.agents}.`);
  sweeper = setInterval(() => sweepRunnerGroup(), SWEEP_MS);
  sweeper.unref();
}

export function stopMemoryGroups() {
  if (sweeper) clearInterval(sweeper);
  sweeper = null;
}

/** Test hook: forget the split. */
export function resetMemoryGroups() {
  stopMemoryGroups();
  state = null;
}
