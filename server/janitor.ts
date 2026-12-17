import { execFile } from 'node:child_process';
import { lstatSync, readdirSync } from 'node:fs';
import { lstat, opendir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { DATA_DIR } from './config.ts';
import { all, get, run } from './db.ts';
import type { Row } from './db.ts';
import { freeFraction, gb, onFreeSpace } from './disk.ts';
import { inside, lastActivity, processCwds, processIn, publishDisk, real, removePinned, SYSTEM_TMP, worktreesOf } from './diskusage.ts';
import type { Worktree } from './diskusage.ts';
import { addJournal } from './store.ts';
import { pruneSites } from './sites.ts';

/**
 * The janitor: Helm cleans the disk itself (task_e4b27b6c0c). Registered artifacts (diskusage.ts) only cover what
 * agents remembered to register, and only merged worktrees went; most projects merge by rebase or squash, so their
 * worktrees never looked merged and piled up. Every hour (and at once when free space drops below 15%) the runner:
 *
 * - removes every git worktree of every project that is clean, idle for 3 hours and used by no open task and no
 *   unfinished agent, with `git worktree remove` (no --force). Its branch stays, so no committed work is lost; a
 *   detached worktree goes only when its commit is on some ref.
 * - in a dirty worktree idle for 24 hours, removes only git-ignored build output (SWEEP_BUILD), never source.
 * - removes top-level entries of the temporary folder owned by Helm's user and untouched for 24 hours, except test
 *   and Claude folders, programs' session folders, and anything holding a repository, a socket or a worktree.
 *
 * Below 10% free the worktree idle times drop to an hour. When a task is done its worktrees go at once (clean) or lose
 * their build output (dirty). Never the main checkout, a folder that is or holds a project, Helm's data, or anything
 * outside the project's folder, its `-wt` folder and /tmp. Each sweep journals one line per project that lost
 * something; the last sweep shows in System › Disk (disk.ts diskStatus().sweep).
 */

const exec = promisify(execFile);
const HOUR = 3600_000;

/** Exported for the tests. */
export const janitorLimits = { idleMs: 3 * HOUR, dirtyIdleMs: 24 * HOUR, pressureIdleMs: HOUR, tmpIdleMs: 24 * HOUR, sweepEveryMs: HOUR, lowGapMs: 10 * 60_000 };
/** Below this fraction free, a sweep starts at once (when the last one was more than lowGapMs ago). */
const LOW = 0.15;
/** Below this, under pressure: idle times drop to pressureIdleMs. */
const PRESSURE = 0.1;
/** Ignored build output a dirty, idle worktree loses. */
export const SWEEP_BUILD = ['target', 'node_modules', 'dist', 'build'];
/** Never swept from the temporary folder: test runs and Claude's own folders. */
const TMP_KEEP = /^(helm-test-|claude-)/;
const OPEN_TASK = ['active', 'paused', 'scheduled'];
const FINISHED_AGENT = ['done', 'closed'];

export type Gone = { path: string; what: 'worktree' | 'build output' | 'temporary'; bytes: number | null; branch?: string | null };
export type ProjectSweep = { projectId: string; removed: Gone[]; kept: { path: string; reason: string }[] };
export type SweepResult = { at: number; pressure: boolean; projects: ProjectSweep[]; tmp: Gone[]; freed: number };
/** What System › Disk shows: the last sweep. */
export type SweepState = { at: number; freed: number; worktrees: number; build: number; tmp: number; pressure: boolean };

/** Bytes a path takes; replaceable in tests. Null when du fails. */
export const janitorMeasure = {
  du: async (path: string): Promise<number | null> => {
    try {
      const out = (await exec('nice', ['-n', '19', 'du', '-sx', '--block-size=1', '--', path], { timeout: 10 * 60_000, maxBuffer: 1 << 20 })).stdout;
      return Number(out.split('\t')[0]) || 0;
    } catch {
      return null;
    }
  },
};

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await exec('git', ['-C', cwd, ...args], { timeout: 60_000, maxBuffer: 16 << 20, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } })).stdout;
}

const strictlyInside = (path: string, root: string) => path !== root && inside(path, root);

/**
 * The newest change in a tree (mtime or ctime of any entry), not following symlinks and not walking into .git or build
 * output (a build inside is a process working there, which keeps it anyway). Too many entries: Infinity (kept).
 * `socket`: a socket was found (a running program's).
 */
async function newestIn(root: string, skipBuild: boolean): Promise<{ newest: number; socket: boolean; repo: boolean }> {
  let newest = 0;
  let seen = 0;
  const stack = [root];
  // Not lstatSync: a walk of a big tree on a busy disk would hold the runner's event loop for minutes.
  const bump = async (p: string) => {
    try {
      const st = await lstat(p);
      newest = Math.max(newest, st.mtimeMs, st.ctimeMs);
    } catch {}
  };
  let repo = false;
  while (stack.length) {
    const dir = stack.pop()!;
    await bump(dir);
    let d;
    try {
      d = await opendir(dir);
    } catch {
      continue;
    }
    for await (const e of d) {
      if (++seen > 500_000) return { newest: Infinity, socket: false, repo };
      const p = join(dir, e.name);
      if (e.isSocket()) return { newest, socket: true, repo };
      if (e.name === '.git' && !(skipBuild && dir === root)) repo = true;
      if (!e.isDirectory() || e.isSymbolicLink()) {
        await bump(p);
        continue;
      }
      if (e.name === '.git' || (skipBuild && SWEEP_BUILD.includes(e.name))) {
        await bump(p);
        continue;
      }
      stack.push(p);
    }
  }
  return { newest, socket: false, repo };
}

/** Unfinished agents (by name) that registered `r`, something in it or a folder holding it, apart from `except`. */
function users(r: string, except: Set<string>): string[] {
  const names: string[] = [];
  for (const a of all('SELECT path, agent_id, users FROM artifacts WHERE removed_at IS NULL')) {
    if (!inside(a.path, r) && !inside(r, a.path)) continue;
    for (const id of [a.agent_id, ...JSON.parse(a.users || '[]')]) {
      if (!id || except.has(id)) continue;
      const ag = get('SELECT name, status FROM agents WHERE id = ?', id);
      if (ag && !FINISHED_AGENT.includes(ag.status) && !names.includes(ag.name)) names.push(ag.name);
    }
  }
  return names;
}

/** Open tasks of a project, and the agents working on them (driver, or the task as theirs). */
function openTasks(projectId: string): { ids: string[]; agents: Map<string, string> } {
  const tasks = all(`SELECT id, driver_agent_id FROM tasks WHERE project_id = ? AND state IN (${OPEN_TASK.map(() => '?').join(',')})`, projectId, ...OPEN_TASK);
  const agents = new Map<string, string>();
  for (const t of tasks) if (t.driver_agent_id) agents.set(t.driver_agent_id, t.id);
  if (tasks.length) for (const a of all(`SELECT id, task_id FROM agents WHERE task_id IN (${tasks.map(() => '?').join(',')})`, ...tasks.map((t) => t.id))) agents.set(a.id, a.task_id);
  return { ids: tasks.map((t) => t.id as string), agents };
}

/** The open task using a worktree: named in its branch or folder, or an agent on it registered the folder. */
function openTaskUsing(r: string, wt: Worktree, open: { ids: string[]; agents: Map<string, string> }): string | null {
  for (const id of open.ids) if ((wt.branch ?? '').includes(id) || r.includes(id)) return id;
  if (!open.agents.size) return null;
  for (const a of all('SELECT path, agent_id, users FROM artifacts WHERE removed_at IS NULL')) {
    if (!inside(a.path, r) && !inside(r, a.path)) continue;
    for (const id of [a.agent_id, ...JSON.parse(a.users || '[]')]) if (id && open.agents.has(id)) return open.agents.get(id)!;
  }
  return null;
}

/** Why Helm must not touch this worktree's folder at all, or null: where it is, what it is. */
function placeProblem(r: string, wt: Worktree, project: Row): string | null {
  if (wt.main) return 'the main checkout';
  const own = real(String(project.path).replace(/\/+$/, ''));
  const wtRoot = real(`${String(project.path).replace(/\/+$/, '')}-wt`);
  const tmp = real(tmpdir());
  if (real(wt.path) !== wt.path.replace(/\/+$/, '')) return 'reached through a symlink';
  if (![own, wtRoot, tmp].some((root) => strictlyInside(r, root))) return "outside the project's folder, its -wt folder and /tmp";
  const data = real(DATA_DIR);
  if (inside(r, data) || inside(data, r)) return "Helm's data";
  for (const q of all('SELECT path FROM projects')) {
    const qr = real(String(q.path).replace(/\/+$/, ''));
    if (inside(qr, r)) return 'a project folder';
    if (inside(r, qr) && !inside(own, qr)) return "inside another project's folder";
  }
  return null;
}

type WtOpts = { pressure: boolean; finishing?: { taskId: string; agents: Set<string> } };

/** One worktree: removed, build output removed, or kept with why. */
async function sweepWorktree(project: Row, wt: Worktree, open: ReturnType<typeof openTasks>, o: WtOpts, out: ProjectSweep) {
  const r = real(wt.path);
  const keep = (reason: string) => void out.kept.push({ path: r, reason });
  const place = placeProblem(r, wt, project);
  if (place) return keep(place);
  try {
    if (!lstatSync(r).isDirectory()) return keep('not a folder');
  } catch {
    return keep('missing');
  }
  const except = o.finishing?.agents ?? new Set<string>();
  const who = users(r, except);
  if (who.length) return keep(`in use by ${who.join(', ')}`);
  const task = openTaskUsing(r, wt, open);
  if (task) return keep(`open task ${task}`);
  const pid = processIn(r);
  if (pid) return keep(`a program (pid ${pid}) works in it`);

  let clean: boolean;
  try {
    clean = (await git(r, 'status', '--porcelain', '--untracked-files=normal')).trim() === '';
  } catch (err) {
    return keep(`git status failed: ${(err as Error).message.split('\n')[0]}`);
  }
  const now = Date.now();
  let idle = Infinity;
  if (!o.finishing) {
    const walk = await newestIn(r, true);
    if (walk.socket) return keep('a socket inside: a program uses it');
    idle = now - Math.max(walk.newest, await lastActivity(r, true));
  }
  const limit = (ms: number) => (o.pressure ? Math.min(ms, janitorLimits.pressureIdleMs) : ms);

  if (clean) {
    if (idle < limit(janitorLimits.idleMs)) return keep('changed recently');
    if (!wt.branch) {
      // Detached: its commit must be on some ref, or removing the worktree would lose it.
      const refs = wt.head ? (await git(project.path, 'for-each-ref', '--contains', wt.head, '--count=1', '--format=%(refname)').catch(() => '')).trim() : '';
      if (!refs) return keep('detached, with a commit no branch or tag holds');
    }
    const bytes = await janitorMeasure.du(r);
    try {
      await git(project.path, 'worktree', 'remove', r);
    } catch (err) {
      return keep(`git worktree remove failed: ${(err as Error).message.split('\n').find((l) => l.startsWith('fatal')) ?? (err as Error).message.split('\n')[0]}`);
    }
    out.removed.push({ path: r, what: 'worktree', bytes, branch: wt.branch });
    return;
  }
  if (idle < limit(janitorLimits.dirtyIdleMs)) return keep('uncommitted changes, changed recently');
  await sweepBuildOutput(r, out);
}

/** Git-ignored build output (SWEEP_BUILD names, anywhere in the worktree) with no tracked file inside. */
async function sweepBuildOutput(r: string, out: ProjectSweep) {
  let listed: string[];
  try {
    listed = (await git(r, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory')).split('\0');
  } catch {
    return;
  }
  for (const rel of listed) {
    if (!rel.endsWith('/')) continue;
    const name = basename(rel.slice(0, -1));
    if (!SWEEP_BUILD.includes(name) || rel.split('/').includes('..') || rel.split('/').includes('.git')) continue;
    const p = join(r, rel.slice(0, -1));
    try {
      const st = lstatSync(p);
      if (st.isSymbolicLink() || !st.isDirectory() || real(p) !== p || !strictlyInside(p, r)) continue;
      if ((await git(r, 'ls-files', '--', rel)).trim()) continue;
    } catch {
      continue;
    }
    if (processIn(p)) continue;
    const bytes = await janitorMeasure.du(p);
    try {
      await removePinned(p);
      out.removed.push({ path: p, what: 'build output', bytes });
    } catch (err) {
      out.kept.push({ path: p, reason: `rm failed: ${(err as Error).message}` });
    }
  }
}

/** Every worktree of one project (a repository shared by two projects is swept once: `seen`). */
async function sweepProject(project: Row, pressure: boolean, seen: Set<string>, allWt: Set<string>): Promise<ProjectSweep> {
  const out: ProjectSweep = { projectId: project.id, removed: [], kept: [] };
  const { known } = await worktreesOf(project.path);
  for (const w of known) allWt.add(real(w.path));
  if (!known.length) return out;
  const main = real(known[0].path);
  if (seen.has(main)) return out;
  seen.add(main);
  const open = openTasks(project.id);
  for (const wt of known) {
    if (wt.main) continue;
    try {
      await sweepWorktree(project, wt, open, { pressure }, out);
    } catch (err) {
      out.kept.push({ path: wt.path, reason: `failed: ${(err as Error).message}` });
    }
  }
  return out;
}

/** Top-level entries of the temporary folder: Helm's user's, untouched for tmpIdleMs, nothing anyone uses. */
/** `uid`: whose entries may go (Helm's user; another in the tests). */
export async function sweepTmp(root = tmpdir(), worktrees: Set<string> = new Set(), uid = process.getuid?.()): Promise<Gone[]> {
  const gone: Gone[] = [];
  const tmp = real(root);
  const data = real(DATA_DIR);
  const projects = all('SELECT path FROM projects').map((q) => real(String(q.path).replace(/\/+$/, '')));
  let names: string[];
  try {
    names = readdirSync(tmp);
  } catch {
    return gone;
  }
  // Which processes work where: read once for the sweep, not once per entry (each read is a pass over /proc).
  const cwds = processCwds();
  for (const name of names) {
    if (TMP_KEEP.test(name) || SYSTEM_TMP.test(name)) continue;
    // The temporary folder can hold tens of thousands of entries: other timers and commands run between them.
    await new Promise((r) => setImmediate(r));
    const p = join(tmp, name);
    let st;
    try {
      st = lstatSync(p);
    } catch {
      continue;
    }
    if (uid !== undefined && st.uid !== uid) continue;
    if (!st.isDirectory() && !st.isFile()) continue;
    if (inside(data, p) || inside(p, data)) continue;
    if (projects.some((q) => inside(q, p) || inside(p, q))) continue;
    if ([...worktrees].some((w) => inside(w, p))) continue;
    if (users(p, new Set()).length || processIn(p, cwds)) continue;
    let newest = Math.max(st.mtimeMs, st.ctimeMs);
    if (st.isDirectory()) {
      const walk = await newestIn(p, false);
      if (walk.socket || walk.repo) continue;
      newest = Math.max(newest, walk.newest);
    }
    if (Date.now() - newest < janitorLimits.tmpIdleMs) continue;
    const bytes = await janitorMeasure.du(p);
    // The sweep's snapshot of working folders may be minutes old by now: asked again, fresh, before removing.
    if (processIn(p)) continue;
    try {
      await removePinned(p);
      gone.push({ path: p, what: 'temporary', bytes });
    } catch {}
  }
  return gone;
}

const sum = (g: Gone[]) => g.reduce((n, x) => n + (x.bytes ?? 0), 0);
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

function journal(projectId: string, removed: Gone[], why: string, taskId: string | null = null) {
  if (!removed.length) return;
  const wts = removed.filter((g) => g.what === 'worktree').length;
  const builds = removed.length - wts;
  const parts = [wts ? plural(wts, 'idle worktree') : '', builds ? plural(builds, 'build output folder') : ''].filter(Boolean).join(' and ');
  const lines = removed.map((g) => `- ${g.path}${g.bytes ? `, ${gb(g.bytes)}` : ''}${g.what === 'worktree' ? (g.branch ? ` (branch ${g.branch} kept)` : ' (detached)') : ' (ignored build output)'}`);
  try {
    addJournal(projectId, null, 'note', `Disk cleanup removed ${parts} (${gb(sum(removed))})`, `${why}\n\n${lines.join('\n')}`, taskId);
  } catch (err) {
    console.error('Janitor: journal failed:', (err as Error).message);
  }
}

function saveState(s: SweepState) {
  run('INSERT INTO disk_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', 'sweep', JSON.stringify(s));
}

let running: Promise<SweepResult> | null = null;
let lastAt = 0;

/** One sweep of every project's worktrees and the temporary folder. One at a time: a second call joins the first. */
export function sweep(opts: { pressure?: boolean; tmpRoot?: string } = {}): Promise<SweepResult> {
  if (running) return running;
  running = sweepNow(opts).finally(() => (running = null));
  return running;
}

async function sweepNow(opts: { pressure?: boolean; tmpRoot?: string }): Promise<SweepResult> {
  const at = Date.now();
  lastAt = at;
  const pressure = opts.pressure ?? freeFraction() < PRESSURE;
  const seen = new Set<string>();
  const allWt = new Set<string>();
  const projects: ProjectSweep[] = [];
  for (const p of all('SELECT * FROM projects ORDER BY name')) {
    try {
      projects.push(await sweepProject(p, pressure, seen, allWt));
    } catch (err) {
      console.error(`Janitor: ${p.name}:`, (err as Error).message);
    }
  }
  const tmp = await sweepTmp(opts.tmpRoot, allWt);
  const why = `Hourly disk cleanup${pressure ? ' (under 10% free: idle for an hour is enough)' : ''}: clean worktrees idle for ${pressure ? 'an hour' : '3 hours'} with no open task, and ignored build output of dirty worktrees idle for ${pressure ? 'an hour' : 'a day'}. Branches are kept.`;
  for (const p of projects) journal(p.projectId, p.removed, why);
  const removed = projects.flatMap((p) => p.removed);
  const freed = sum(removed) + sum(tmp);
  try {
    saveState({ at, freed, worktrees: removed.filter((g) => g.what === 'worktree').length, build: removed.filter((g) => g.what === 'build output').length, tmp: tmp.length, pressure });
  } catch {}
  if (removed.length || tmp.length) {
    console.log(`Janitor: freed ${gb(freed)} (${removed.length} in projects, ${tmp.length} in the temporary folder)`);
    publishDisk();
  }
  return { at, pressure, projects, tmp, freed };
}

/**
 * A task is done: its worktrees (named for it, or registered by its agents) go now if clean, or lose their ignored
 * build output if dirty. Its own agents are not "in use" (they are finishing); any other unfinished agent is.
 */
export async function afterTaskDone(taskId: string): Promise<Gone[]> {
  const t = get('SELECT id, project_id, driver_agent_id FROM tasks WHERE id = ?', taskId);
  if (!t) return [];
  const project = get('SELECT * FROM projects WHERE id = ?', t.project_id);
  if (!project) return [];
  const agents = new Set<string>(all('SELECT id FROM agents WHERE task_id = ?', taskId).map((a) => a.id as string));
  if (t.driver_agent_id) agents.add(t.driver_agent_id);
  const mine = all('SELECT path, agent_id, users FROM artifacts WHERE removed_at IS NULL AND project_id = ?', project.id)
    .filter((a) => [a.agent_id, ...JSON.parse(a.users || '[]')].some((id) => id && agents.has(id)))
    .map((a) => real(a.path));
  const { known } = await worktreesOf(project.path);
  const out: ProjectSweep = { projectId: project.id, removed: [], kept: [] };
  const open = openTasks(project.id);
  for (const wt of known) {
    if (wt.main) continue;
    const r = real(wt.path);
    if (!((wt.branch ?? '').includes(taskId) || r.includes(taskId) || mine.includes(r))) continue;
    try {
      await sweepWorktree(project, wt, open, { pressure: false, finishing: { taskId, agents } }, out);
    } catch (err) {
      out.kept.push({ path: r, reason: `failed: ${(err as Error).message}` });
    }
  }
  journal(project.id, out.removed, `The task is done: its clean worktrees are removed (branches kept), dirty ones lose only ignored build output.`, taskId);
  if (out.removed.length) publishDisk();
  return out.removed;
}

/** The last sweep, for System › Disk. */
export function sweepState(): SweepState | null {
  try {
    const r = get("SELECT value FROM disk_state WHERE key = 'sweep'");
    return r ? JSON.parse(r.value) : null;
  } catch {
    return null;
  }
}

// ---------- the timer (runner) ----------

let timer: ReturnType<typeof setInterval> | null = null;
let first: ReturnType<typeof setTimeout> | null = null;
const runSweep = () => {
  try {
    pruneSites();
  } catch (err) {
    console.error('Janitor (sites):', err);
  }
  void sweep().catch((err) => console.error('Janitor:', err));
};

/**
 * Off under NODE_ENV=test (tests and helm-ui-check scratch servers, which may hold a copy of the live database whose
 * project paths are real folders on this machine) unless HELM_JANITOR=1.
 */
export const janitorOn = () => process.env.NODE_ENV !== 'test' || process.env.HELM_JANITOR === '1';

/** A task was just marked done: its worktrees once its agents have had a minute to finish. */
export function afterTaskDoneSoon(taskId: string) {
  if (!janitorOn()) return;
  setTimeout(() => void afterTaskDone(taskId).catch((err) => console.error('Janitor (task done):', err)), 60_000).unref();
}

export function startJanitor() {
  if (!janitorOn()) return;
  first = setTimeout(runSweep, 2 * 60_000);
  timer = setInterval(runSweep, janitorLimits.sweepEveryMs);
  // Free space crossing below 15% (or below 10%): a sweep at once, not more often than every ten minutes.
  onFreeSpace((fraction, before) => {
    const crossed = (line: number) => fraction < line && before >= line;
    if ((crossed(LOW) || crossed(PRESSURE)) && Date.now() - lastAt > janitorLimits.lowGapMs) runSweep();
  });
}
export function stopJanitor() {
  if (timer) clearInterval(timer);
  if (first) clearTimeout(first);
  timer = first = null;
  onFreeSpace(null);
}
