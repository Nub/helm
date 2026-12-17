import { accessSync, constants, existsSync, lstatSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { delimiter, join, resolve, sep } from 'node:path';
import { DATA_DIR } from './config.ts';
import { all } from './db.ts';
import type { Row } from './db.ts';
import { getDiskSettings, onLowDisk, diskLevel, gb } from './disk.ts';
import { getSetting } from './settings.ts';
import { addJournal } from './store.ts';

/**
 * A shared compile cache per project and host (setting "compile_cache"): Rust builds go through
 * sccache (RUSTC_WRAPPER), so a new work tree or workspace of the project reuses what earlier ones compiled instead of
 * building main from scratch. Each build keeps its own target folder (no shared CARGO_TARGET_DIR: parallel builds
 * would take turns on cargo's lock).
 *
 * - This machine: agents' processes and the commands Helm runs for them get the variables when the project has a
 *   Cargo.toml at its root and sccache is on PATH. The cache is <HELM_DATA>/compile-cache/<project>/sccache.
 * - Host workspaces: the runner (hostwork.ts) sets them when it finds sccache on the runner's PATH; the cache is
 *   <work root>/cache/<project>/sccache, next to the host's other caches.
 * - One sccache server per project and host, on its own socket (SCCACHE_SERVER_UDS) beside the cache: a server
 *   started for one project would otherwise serve every project from its cache folder. sccache keeps the cache
 *   under SCCACHE_CACHE_SIZE itself, dropping the least recently used entries.
 * - One total cap across projects (System › Disk, default 40 GB), shared out by capGb: projects with a builder running
 *   split what the idle ones' floors (2 GB) leave; with none running, all split it evenly. sccache trims itself on the
 *   next compile, so a folder nothing is compiling into is trimmed by Helm (trimIdle), oldest files first, when the
 *   caches together pass the total or free space is low (then idle ones go down to the floor). Only inside
 *   <HELM_DATA>/compile-cache; never a project with a builder running.
 * - Nothing is installed: a host without sccache builds as before, and the Hosts page says how to add it.
 */

export const SOCKET = 'server.sock';
/** Unix sockets take at most 107 bytes of path; past that the server gets a port of its own instead. */
const SOCKET_MAX = 100;

export const cacheSlug = (s: string) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'job';

/** Whether the project uses the shared compile cache (on by default). */
export const cacheOn = (projectId: string) => getSetting(projectId, 'compile_cache');
export const FLOOR_GB = 2;

/** Projects with a builder working now: their caches are in use. */
export const activeProjectIds = (): Set<string> =>
  new Set(all("SELECT DISTINCT project_id FROM agents WHERE role_id = 'builder' AND parent_id IS NOT NULL AND status IN ('working','waiting')").map((r) => r.project_id as string));

/** Projects whose builds use the cache on this machine. */
const cachedProjects = (): Row[] => all('SELECT * FROM projects WHERE archived = 0').filter((p) => isRust(p) && cacheOn(p.id));

/** Every project's share of the total cap, in GB (whole numbers, at least 1): the shares add up to the total. */
export function shares(projects: Row[], active: Set<string>, total = getDiskSettings().compileCacheGB): Map<string, number> {
  const out = new Map<string, number>();
  const live = projects.filter((p) => active.has(p.id));
  const n = projects.length;
  if (!n) return out;
  const idleEach = live.length ? Math.min(FLOOR_GB, total / n) : total / n;
  const liveEach = live.length ? (total - idleEach * (n - live.length)) / live.length : 0;
  for (const p of projects) out.set(p.id, Math.max(1, Math.floor(active.has(p.id) ? liveEach : idleEach)));
  return out;
}

/** The cap in GB for a project on a machine: its share of the one total (see shares). */
export function capGb(projectId: string): number {
  const projects = cachedProjects();
  if (!projects.some((p) => p.id === projectId)) return FLOOR_GB;
  return shares(projects, activeProjectIds()).get(projectId) ?? FLOOR_GB;
}

/** The folder of this machine's cache for a project: the sccache store in sccache/, the server's socket beside it. */
export const localCacheRoot = (project: Row) => join(DATA_DIR, 'compile-cache', cacheSlug(project.name));

let found: { at: number; path: string; value: string | null } | null = null;
/** sccache on PATH (this process's by default), or null; looked up again after a minute. */
export function findSccache(pathVar = process.env.PATH ?? ''): string | null {
  if (found && found.path === pathVar && Date.now() - found.at < 60_000) return found.value;
  let value: string | null = null;
  for (const dir of pathVar.split(delimiter).filter(Boolean)) {
    const f = join(dir, 'sccache');
    try {
      if (!statSync(f).isFile()) continue;
      accessSync(f, constants.X_OK);
      value = f;
      break;
    } catch {}
  }
  found = { at: Date.now(), path: pathVar, value };
  return value;
}
export const _resetFound = () => (found = null);

/** A port for a project's server when it cannot have a socket (a long path, Windows): stable per folder, away from sccache's 4226. */
export const portFor = (dir: string) => 20000 + ([...dir].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % 20000);

/** The sccache variables for a cache folder (made by the caller). */
export function sccacheVars(wrapper: string, root: string, gbCap: number): Record<string, string> {
  const sock = join(root, SOCKET);
  return {
    RUSTC_WRAPPER: wrapper,
    SCCACHE_DIR: join(root, 'sccache'),
    SCCACHE_CACHE_SIZE: `${gbCap}G`,
    ...(sock.length <= SOCKET_MAX ? { SCCACHE_SERVER_UDS: sock } : { SCCACHE_SERVER_PORT: String(portFor(root)) }),
  };
}

/** Whether the project builds Rust: a Cargo.toml at its root. */
export const isRust = (project: Row) => !!project?.path && existsSync(join(project.path, 'Cargo.toml'));

/** The variables for an agent's process or a command Helm runs for it on this machine, or {}. */
export function compileCacheEnv(project: Row | null | undefined, pathVar?: string): Record<string, string> {
  if (!project || !isRust(project) || !cacheOn(project.id)) return {};
  const sc = findSccache(pathVar);
  if (!sc) return {};
  const root = localCacheRoot(project);
  try {
    mkdirSync(join(root, 'sccache'), { recursive: true });
  } catch {
    return {};
  }
  return sccacheVars(sc, root, capGb(project.id));
}

/** The line agents are told, or ''. */
export function compileCachePrompt(project: Row | null | undefined): string {
  const env = compileCacheEnv(project);
  if (!env.RUSTC_WRAPPER) return '';
  return `Rust builds go through sccache (RUSTC_WRAPPER is set), a compile cache this project's work trees and host workspaces share on each machine (capped at ${env.SCCACHE_CACHE_SIZE.replace('G', ' GB')}), so a fresh work tree reuses what others compiled. Keep its variables; \`sccache --show-stats\` shows hits. Each work tree keeps its own target folder.`;
}


// ---------- trimming ----------

const root = () => resolve(DATA_DIR, 'compile-cache');
const inside = (p: string) => resolve(p).startsWith(root() + sep);

type Entry = { path: string; bytes: number; at: number };
function filesUnder(dir: string, out: Entry[] = []): Entry[] {
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {}
  for (const n of names) {
    const p = join(dir, n);
    try {
      const st = lstatSync(p);
      if (st.isDirectory()) filesUnder(p, out);
      else if (st.isFile()) out.push({ path: p, bytes: st.size, at: Math.max(st.atimeMs, st.mtimeMs) });
    } catch {}
  }
  return out;
}
const sizeOf = (dir: string) => filesUnder(dir).reduce((n, f) => n + f.bytes, 0);

/** Remove the oldest files of a project's sccache folder until it holds at most `targetBytes`. Returns the bytes removed. */
export function trimFolder(dir: string, targetBytes: number): number {
  if (!inside(dir)) return 0;
  const files = filesUnder(dir).sort((a, b) => a.at - b.at);
  let size = files.reduce((n, f) => n + f.bytes, 0);
  let removed = 0;
  for (const f of files) {
    if (size <= targetBytes) break;
    try {
      rmSync(f.path);
      size -= f.bytes;
      removed += f.bytes;
    } catch {}
  }
  return removed;
}

/**
 * Trim the idle projects' caches (no builder running) when the caches together pass the total cap or space is low:
 * down to the project's share, or to the floor when space is low. Journals each project's trim. Returns the bytes removed.
 */
export function trimIdle(): number {
  const projects = cachedProjects();
  const active = activeProjectIds();
  const low = diskLevel() !== 'ok';
  const sh = shares(projects, active);
  const caches = projects.map((p) => ({ p, dir: join(localCacheRoot(p), 'sccache') })).filter((c) => existsSync(c.dir));
  const sizes = new Map(caches.map((c) => [c.p.id as string, sizeOf(c.dir)]));
  const total = [...sizes.values()].reduce((a, b) => a + b, 0);
  if (!low && total <= getDiskSettings().compileCacheGB * 1e9) return 0;
  let freed = 0;
  for (const c of caches) {
    if (active.has(c.p.id)) continue;
    const target = (low ? FLOOR_GB : sh.get(c.p.id) ?? FLOOR_GB) * 1e9;
    const removed = trimFolder(c.dir, target);
    if (!removed) continue;
    freed += removed;
    try {
      addJournal(c.p.id, null, 'note', `Compile cache trimmed by ${gb(removed)}`, `${low ? 'Free space is low' : 'The compile caches passed the total cap'}: this project's cache on this machine (idle) was cut from ${gb(sizes.get(c.p.id) ?? 0)} to its share of ${gb(target)}, oldest files first.`, null);
    } catch {}
  }
  return freed;
}

let soon: ReturnType<typeof setTimeout> | null = null;
/** trimIdle shortly (builders starting or finishing, low disk): one run for a burst of calls. */
export function trimSoon() {
  if (soon) return;
  soon = setTimeout(() => {
    soon = null;
    try {
      trimIdle();
    } catch (err) {
      console.error('Compile cache trim:', err);
    }
  }, 5_000);
  soon.unref();
}
export const startCompileCacheGuard = () => onLowDisk(trimSoon);
