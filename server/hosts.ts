import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { defaultHelmUrl, helmUrlError } from './hostdata.ts';
import { cacheVars, keepLineOk, pathAdditions, platformOf, PLATFORMS, rootError, runnerPath, usesSlot } from './hostwork.ts';
import type { Platform } from './hostwork.ts';
import { detectPlatform, parseUnixStats, parseWindowsStats, stripSshNoise, unixScript, windowsScript } from './hoststats.ts';
import type { HostStats } from './hoststats.ts';
import { sharedBuildPrompt } from './sharedbuild.ts';
import { cacheOn, compileCachePrompt, isRust } from './compilecache.ts';
import { heavyAsked, heavyDropped, heavyEnded, heavyStarted, onCommandClaimEnd, runningJobs } from './commands.ts';
import { cpus, hostname, loadavg } from 'node:os';
import { bus } from './bus.ts';
import { all, get, newId, now, run } from './db.ts';
import type { Row } from './db.ts';
import { getAgent, touchProject } from './store.ts';

/**
 * Hosts: machines a project's agents may use over SSH. A host is defined once
 * for the install and attached to any number of projects. This machine is the
 * built-in local host, implicitly attached to every project. Agents claim a
 * host with a one-line activity before using it; claims are what the
 * dashboard shows, and an exclusive host takes one claim at a time.
 */

// ---------- validation ----------

/**
 * `user@host`, `host` or an ssh config alias. Only characters that cannot be
 * read as an ssh option or by a shell: no leading "-", no spaces, no quotes or
 * metacharacters. IPv6 literals are allowed through the ":".
 */
const SSH_TARGET = /^(?:[A-Za-z0-9_][A-Za-z0-9._-]{0,63}@)?[A-Za-z0-9_:][A-Za-z0-9._:-]{0,252}$/;

export function sshTargetError(target: string): string | null {
  if (!target) return 'Give the SSH address, like user@buildbox or an alias from ~/.ssh/config.';
  if (!SSH_TARGET.test(target)) return 'The SSH address may only be user@host or an ssh config alias: letters, digits, ".", "_", "-", ":" and one "@", not starting with "-".';
  return null;
}

export type HostInput = { resources?: unknown; name?: unknown; ssh_target?: unknown; port?: unknown; purpose?: unknown; notes?: unknown; exclusive?: unknown; platform?: unknown; work_root?: unknown; work_env?: unknown; work_setup?: unknown; work_caches?: unknown; work_keep?: unknown; helm_url?: unknown };

/**
 * Checks and normalises user input for a host; `existing` is set when editing. Every field must
 * have its own JSON type: text fields strings, port an integer (or a string of digits, or null or
 * "" to clear it), exclusive a boolean. Anything else is a 400 with a message, not a coercion.
 */
export function hostFields(b: HostInput, existing?: Row): { fields: Record<string, unknown> } | { error: string } {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return { error: 'Send the host as a JSON object.' };
  const textFields = { name: 'name', ssh_target: 'SSH address', purpose: 'purpose', notes: 'notes' } as const;
  for (const [key, label] of Object.entries(textFields)) {
    const v = b[key as keyof HostInput];
    if (v !== undefined && v !== null && typeof v !== 'string') return { error: `The ${label} must be text.` };
  }
  if (b.port !== undefined && b.port !== null && typeof b.port !== 'number' && !(typeof b.port === 'string' && /^\s*\d*\s*$/.test(b.port))) {
    return { error: 'The port must be a number from 1 to 65535, or empty for the default.' };
  }
  if (b.exclusive !== undefined && typeof b.exclusive !== 'boolean') return { error: 'exclusive must be true or false.' };
  const fields: Record<string, unknown> = {};
  if (b.name !== undefined || !existing) {
    const name = String(b.name ?? '').trim();
    if (!name || name.length > 40 || /[\n\r\t]/.test(name)) return { error: 'Give the host a name of up to 40 characters.' };
    const clash = get('SELECT id FROM hosts WHERE name = ? AND id != ?', name, existing?.id ?? '');
    if (clash) return { error: `There is already a host called "${name}".` };
    fields.name = name;
  }
  if (!existing?.is_local) {
    if (b.ssh_target !== undefined || !existing) {
      const target = String(b.ssh_target ?? '').trim();
      const err = sshTargetError(target);
      if (err) return { error: err };
      fields.ssh_target = target;
    }
    if (b.port !== undefined) {
      if (b.port === null || (typeof b.port === 'string' && !b.port.trim())) fields.port = null;
      else {
        const port = Number(b.port);
        if (!Number.isInteger(port) || port < 1 || port > 65535) return { error: 'The port must be a number from 1 to 65535.' };
        fields.port = port;
      }
    }
  }
  if (b.purpose !== undefined) {
    const purpose = String(b.purpose ?? '').trim();
    if (purpose.length > 160 || /\n/.test(purpose)) return { error: 'Keep the purpose to one line of up to 160 characters.' };
    fields.purpose = purpose;
  }
  if (b.notes !== undefined) fields.notes = String(b.notes ?? '').slice(0, 8000);
  if (b.exclusive !== undefined) fields.exclusive = b.exclusive ? 1 : 0;
  // Shared resources besides the heavy slot ("gpu, camera:2"): the host's list from now on.
  if (b.resources !== undefined) {
    if (typeof b.resources !== "string") return { error: "Shared resources must be text, like gpu or gpu:2." };
    const parsed = parseResources(b.resources);
    if ("error" in parsed) return { error: parsed.error };
    fields.resources = parsed.list;
  }
  // Which scripts it gets (hostwork.ts). This machine's is what Helm runs on.
  if (b.platform !== undefined && !existing?.is_local) {
    if (typeof b.platform !== 'string' || !(PLATFORMS as readonly string[]).includes(b.platform)) return { error: 'The platform is linux, macos or windows.' };
    fields.platform = b.platform;
  }
  // The address the host reaches Helm at for transfers (hostdata.ts); empty: the default (this machine's LAN address).
  if (b.helm_url !== undefined && !existing?.is_local) {
    if (b.helm_url !== null && typeof b.helm_url !== 'string') return { error: 'The Helm address must be text.' };
    const u = String(b.helm_url ?? '').trim().replace(/\/+$/, '');
    const err = helmUrlError(u);
    if (err) return { error: err };
    fields.helm_url = u;
  }
  // Clean workspaces (hostwork.ts): where they go, PATH additions, a setup line, cache variables, kept build folders.
  for (const k of ['work_root', 'work_env', 'work_setup', 'work_caches', 'work_keep'] as const) {
    const v = b[k];
    if (v === undefined) continue;
    if (v !== null && typeof v !== 'string') return { error: `${k} must be text.` };
    const t = String(v ?? '').trim();
    if (k === 'work_root') {
      const root = t || '~/.helm-work';
      const err = rootError(root);
      if (err) return { error: err };
      fields.work_root = root;
    } else if (k === 'work_env') {
      const bad = t.split('\n').map((l) => l.trim()).filter(Boolean).find((l) => !pathAdditions(l).length);
      if (bad) return { error: `PATH additions are folders, one per line, starting with / or ~/ ("${bad}" is not).` };
      fields.work_env = t;
    } else if (k === 'work_caches') {
      const bad = t.split('\n').map((l) => l.trim()).filter(Boolean).find((l) => !cacheVars(l).length);
      if (bad) return { error: `Cache variables are variable names, one per line ("${bad}" is not).` };
      fields.work_caches = t;
    } else if (k === 'work_keep') {
      const bad = t.split('\n').map((l) => l.trim()).filter(Boolean).find((l) => !keepLineOk(l));
      if (bad) return { error: `Build folders are paths inside the code, one per line, like target or CARGO_TARGET_DIR=target ("${bad}" is not).` };
      fields.work_keep = t;
    } else fields.work_setup = t.slice(0, 2000);
  }
  return { fields };
}

// ---------- rows ----------

export function getHost(id: string): Row | undefined {
  return get('SELECT * FROM hosts WHERE id = ?', id);
}

/** The built-in row for this machine. Created on first start; its name follows the machine's. */
export function localHost(): Row {
  const row = get('SELECT * FROM hosts WHERE is_local = 1');
  if (row) return row;
  let name = hostname() || 'this machine';
  if (get('SELECT id FROM hosts WHERE name = ?', name)) name = `${name} (local)`;
  run(
    'INSERT INTO hosts (id, name, purpose, is_local, check_state, created_at, updated_at) VALUES (?,?,?,?,?,?,?)',
    newId('host'), name, 'Where Helm and its agents run', 1, 'online', now(), now(),
  );
  return get('SELECT * FROM hosts WHERE is_local = 1')!;
}

export function createHost(fields: Record<string, unknown>): Row {
  const id = newId('host');
  run(
    'INSERT INTO hosts (id, name, ssh_target, port, purpose, notes, exclusive, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)',
    id, fields.name, fields.ssh_target, fields.port ?? null, fields.purpose ?? '', fields.notes ?? '', fields.exclusive ?? 0, now(), now(),
  );
  // The workspace settings (hostwork.ts), when given.
  const work = Object.fromEntries(Object.entries(fields).filter(([k]) => k.startsWith('work_') || k === 'platform' || k === 'resources' || k === 'helm_url'));
  if (Object.keys(work).length) updateHost(getHost(id)!, work);
  return getHost(id)!;
}

export function updateHost(host: Row, all: Record<string, unknown>) {
  const { resources, ...fields } = all;
  // Resources live in their own table; the runner's sweep grants any slot this frees (and tells the agent).
  if (resources) setHostResources(host.id, resources as Resource[]);
  const keys = Object.keys(fields);
  if (!keys.length) return;
  run(`UPDATE hosts SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`, ...keys.map((k) => fields[k]), now(), host.id);
  // A new address makes the last check meaningless.
  if ('ssh_target' in fields || 'port' in fields) run("UPDATE hosts SET check_state = 'unknown', check_error = '', load = '', cpus = NULL WHERE id = ?", host.id);
}

/** Projects a host is attached to. The local host belongs to every project. */
function projectIdsFor(host: Row): string[] {
  if (host.is_local) return all('SELECT id FROM projects').map((p) => p.id);
  return all('SELECT project_id FROM project_hosts WHERE host_id = ?', host.id).map((r) => r.project_id);
}

/**
 * Tell open browsers that hosts changed: the Hosts page, and every project
 * that shows these hosts. Projects are notified without bumping their
 * "updated" time, since nothing in the project itself changed.
 */
export function hostsChanged(hostIds: string[], extraProjects: string[] = []) {
  const projects = new Set(extraProjects);
  for (const id of hostIds) {
    const host = getHost(id);
    if (host) for (const p of projectIdsFor(host)) projects.add(p);
  }
  bus.publish({ type: 'hosts' });
  for (const projectId of projects) bus.publish({ type: 'project', projectId });
}

export function attachHost(projectId: string, hostId: string) {
  run('INSERT OR IGNORE INTO project_hosts (project_id, host_id, created_at) VALUES (?,?,?)', projectId, hostId, now());
  touchProject(projectId);
  hostsChanged([hostId]);
}

/** Detaching also drops the project's agents' claims on that host. */
export function detachHost(projectId: string, hostId: string) {
  run('DELETE FROM project_hosts WHERE project_id = ? AND host_id = ?', projectId, hostId);
  run('DELETE FROM host_claims WHERE project_id = ? AND host_id = ?', projectId, hostId);
  touchProject(projectId);
  hostsChanged([hostId]);
}

export function deleteHost(host: Row) {
  const projects = projectIdsFor(host);
  run('DELETE FROM hosts WHERE id = ?', host.id);
  for (const p of projects) touchProject(p);
  bus.publish({ type: 'hosts' });
}

// ---------- views ----------

export type ClaimView = { id: string; host_id: string; agent_id: string; agent_name: string; project_id: string; project_name: string; activity: string; created_at: number; updated_at: number; heavy?: number; resource?: string | null; expires_at?: number | null; task_id?: string | null; task_title?: string | null };
export type QueueView = { id: string; host_id: string; resource: string; agent_id: string; agent_name: string; project_id: string; project_name: string; task_id: string | null; task_title: string | null; activity: string; asked_at: number };

function claimsFor(hostIds: string[]): ClaimView[] {
  if (!hostIds.length) return [];
  return all(
    `SELECT c.id, c.host_id, c.agent_id, a.name AS agent_name, c.project_id, p.name AS project_name, c.activity, c.created_at, c.updated_at, c.heavy, c.resource, c.expires_at,
            COALESCE(c.task_id, a.task_id) AS task_id, t.title AS task_title
       FROM host_claims c JOIN agents a ON a.id = c.agent_id JOIN projects p ON p.id = c.project_id LEFT JOIN tasks t ON t.id = COALESCE(c.task_id, a.task_id)
      WHERE c.host_id IN (${hostIds.map(() => '?').join(',')}) ORDER BY c.created_at`,
    ...hostIds,
  ) as ClaimView[];
}

function queuesFor(hostIds: string[]): QueueView[] {
  if (!hostIds.length) return [];
  return all(
    `SELECT q.id, q.host_id, q.resource, q.agent_id, a.name AS agent_name, q.project_id, p.name AS project_name, q.task_id, t.title AS task_title, q.activity, q.asked_at
       FROM resource_queue q JOIN agents a ON a.id = q.agent_id JOIN projects p ON p.id = q.project_id LEFT JOIN tasks t ON t.id = q.task_id
      WHERE q.host_id IN (${hostIds.map(() => "?").join(",")}) ORDER BY q.seq`,
    ...hostIds,
  ) as QueueView[];
}

/**
 * Each resource of a host with its holders and queue: declared ones always, the heavy slot while in use. gpu_alert: a
 * process on the GPU while nobody holds its lease (hoststats.ts gpu_procs).
 */
function resourceViews(h: Row, claims: ClaimView[], queue: QueueView[]) {
  return hostResources(h.id)
    .map((r) => ({ ...r, label: r.name === HEAVY ? "Heavy jobs" : r.name === "gpu" ? "GPU" : r.name, holders: claims.filter((c) => c.resource === r.name), queue: queue.filter((q) => q.resource === r.name) }))
    .filter((r) => r.name !== HEAVY || r.holders.length || r.queue.length || all("SELECT 1 FROM host_resources WHERE host_id = ? AND name = ?", h.id, HEAVY).length);
}

/** Desktop and system processes that always hold some GPU memory; never an outlier whatever they use. */
export const DESKTOP_PROCS = /^(dwm|csrss|explorer|winlogon|sihost|taskhostw|searchhost|searchapp|startmenuexperiencehost|shellexperiencehost|textinputhost|applicationframehost|lockapp|fontdrvhost|widgets|systemsettings|xorg|xwayland|x|gnome-shell|gnome-shell-calendar-service|kwin_x11|kwin_wayland|plasmashell|mutter|sway|weston|gdm|gdm-x-session|sddm|lightdm|compiz|windowserver|loginwindow|dock|controlcenter|systemuiserver)(\.exe)?$/i;
const OUTLIER_MIN_MIB = 1536;
const OUTLIER_FRACTION = 0.15;
const OUTLIER_UTIL = 40;

/**
 * Outliers on a host's GPU while no one holds its gpu lease, "python3 (2.1 GB)", or null. A process counts when it uses
 * at least max(1.5 GB, 15% of the VRAM); when the driver gives no per-process memory (Windows: N/A), when the GPU is
 * at least 40% busy. Desktop and system processes never count.
 */
export function gpuAlert(h: Row, stats: HostStats | null, claims: ClaimView[]): string | null {
  const procs = (stats?.gpu_procs ?? []).filter((p) => !DESKTOP_PROCS.test(p.name));
  if (!procs.length || !hostResources(h.id).some((r) => r.name === "gpu") || claims.some((c) => c.resource === "gpu")) return null;
  const total = (stats?.gpus ?? []).reduce((n, g) => n + (g.mem?.total ?? 0) / 1048576, 0);
  const limit = Math.max(OUTLIER_MIN_MIB, total * OUTLIER_FRACTION);
  const busy = Math.max(0, ...(stats?.gpus ?? []).map((g) => g.util ?? 0)) >= OUTLIER_UTIL;
  const out = procs.filter((p) => (p.mem != null ? p.mem >= limit : busy));
  if (!out.length) return null;
  return out.slice(0, 3).map((p) => `${p.name}${p.mem != null ? ` (${(p.mem / 1024).toFixed(1)} GB)` : ""}`).join(", ") + (out.length > 3 ? ` and ${out.length - 3} more` : "");
}

/** A host as the web app shows it: health, the projects sharing it and who is on it now. */
function hostViews(hosts: Row[]): Row[] {
  const claims = claimsFor(hosts.map((h) => h.id));
  const queue = queuesFor(hosts.map((h) => h.id));
  const projects = all('SELECT ph.host_id, p.id, p.name, p.path FROM project_hosts ph JOIN projects p ON p.id = ph.project_id WHERE p.archived = 0 ORDER BY p.name');
  const everyProject = hosts.some((h) => h.is_local) ? all('SELECT id, name, path FROM projects WHERE archived = 0 ORDER BY position, created_at') : [];
  // Rust projects that would share a compile cache (compilecache.ts): named on a host without sccache.
  const rust = new Set([...projects, ...everyProject].filter((p) => isRust(p) && cacheOn(p.id)).map((p) => p.id));
  const jobs = runningJobs();
  return hosts.map((h) => {
    const stats: HostStats | null = h.stats ? JSON.parse(h.stats) : null;
    const mine = claims.filter((c) => c.host_id === h.id);
    const users = h.is_local ? everyProject : projects.filter((p) => p.host_id === h.id);
    return {
    ...h,
    stats,
    resources: resourceViews(h, mine, queue.filter((q) => q.host_id === h.id)),
    resources_text: resourcesText(h.id),
    gpu_alert: h.check_state === "online" || h.is_local ? gpuAlert(h, stats, mine) : null,
    checking: checking.has(h.id),
    projects: users.map((p) => ({ id: p.id, name: p.name })),
    sccache_missing: stats?.sccache === '' && (h.is_local || h.check_state === 'online') ? users.filter((p) => rust.has(p.id)).map((p) => p.name) : [],
    helm_url_default: h.is_local ? null : defaultHelmUrl(),
    claims: mine,
    jobs: jobs.filter((j) => j.host_id === h.id),
  };
  });
}

const ORDER = 'ORDER BY is_local DESC, name COLLATE NOCASE';

/** Every host, for the global Hosts page. */
export function allHostViews(): Row[] {
  localHost();
  return hostViews(all(`SELECT * FROM hosts ${ORDER}`));
}

/** Hosts attached to a project, the local one first. */
export function projectHosts(projectId: string): Row[] {
  localHost();
  return all(`SELECT * FROM hosts WHERE is_local = 1 OR id IN (SELECT host_id FROM project_hosts WHERE project_id = ?) ${ORDER}`, projectId);
}

export function projectHostViews(projectId: string): Row[] {
  return hostViews(projectHosts(projectId));
}

// ---------- claims ----------

/** A host this project can use, by name or id. */
export function findProjectHost(projectId: string, ref: string): Row | undefined {
  const r = ref.trim();
  return projectHosts(projectId).find((h) => h.id === r || h.name.toLowerCase() === r.toLowerCase());
}

const sshCommand = (h: Row) => (h.is_local ? '' : `ssh ${h.port ? `-p ${h.port} ` : ''}${h.ssh_target}`);

function since(ts: number): string {
  const m = Math.round((now() - ts) / 60000);
  if (m < 1) return 'just now';
  if (m < 120) return `${m} min ago`;
  return `${Math.round(m / 60)} h ago`;
}

// ---------- resources, the queue and leases ----------

/**
 * Shared resources: each host has a heavy-job slot (one build, suite or render at a time) and may declare others, like
 * gpu with 1 slot (host_resources; a GPU seen in a sample adds gpu to a host whose list was never set). Every project's
 * agents queue for the same slots:
 * - claim_host with a resource (heavy: true is the heavy slot) is granted at once when a slot is free and nobody is
 *   queued for it, else the agent joins one FIFO queue for that host and resource, whatever its project. When a slot
 *   frees, Helm grants it to the head of the queue and wakes that agent with a note.
 * - A grant is a lease (default LEASE_DEFAULT_MIN, up to LEASE_MAX_MIN): renewed while a command bound to it runs
 *   (commands.ts binds long and background commands to it), ended by release_host, by its agent having nothing running
 *   for LEASE_IDLE_MS, by the agent stopping or closing, or by expiry. Expiry and idle drops are noted to the holder.
 * - No hold-and-wait: an agent holding a resource that asks for another one it would have to wait for is refused, and
 *   an agent that is granted something leaves every queue it was in. So no two holders ever wait on each other.
 * The runner sweeps leases every minute (sweepLeases).
 */
export const HEAVY = 'heavy';
export const LEASE_DEFAULT_MIN = 30;
export const LEASE_MAX_MIN = 240;
export const LEASE_IDLE_MS = 5 * 60_000;
/** Agent statuses that hold nothing (runtime.ts releases their claims). */
export const ENDED = ['closed', 'done', 'interrupted', 'error'];

export type Resource = { name: string; slots: number };

/** A host's resources: the heavy-job slot every host has (1 unless declared otherwise) and its declared ones. */
export function hostResources(hostId: string): Resource[] {
  const rows = all('SELECT name, slots FROM host_resources WHERE host_id = ? ORDER BY name', hostId).map((r) => ({ name: String(r.name), slots: Number(r.slots) }));
  return rows.some((r) => r.name === HEAVY) ? rows : [{ name: HEAVY, slots: 1 }, ...rows];
}

const RES_NAME = /^[a-z][a-z0-9-]{0,19}$/;

/** "gpu", "gpu:2", "camera" (comma or line separated) as resources, or why not. */
export function parseResources(text: string): { list: Resource[] } | { error: string } {
  const list: Resource[] = [];
  for (const part of String(text ?? '').split(/[\n,]/).map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    const m = /^([^:\s]+)\s*(?::\s*(\d+))?$/.exec(part);
    const slots = m?.[2] ? Number(m[2]) : 1;
    if (!m || !RES_NAME.test(m[1]) || slots < 1 || slots > 64) return { error: `Shared resources are names with an optional slot count, like gpu or gpu:2 ("${part}" is not).` };
    if (!list.some((r) => r.name === m[1])) list.push({ name: m[1], slots });
  }
  return { list };
}

/** The user set a host's resources: its list from now on (a GPU seen later adds nothing). */
export function setHostResources(hostId: string, list: Resource[]) {
  run('DELETE FROM host_resources WHERE host_id = ?', hostId);
  for (const r of list) run('INSERT INTO host_resources (host_id, name, slots, created_at) VALUES (?,?,?,?)', hostId, r.name, r.slots, now());
  run('UPDATE hosts SET resources_declared = 1 WHERE id = ?', hostId);
}

/** The resources as the host form edits them: declared ones only ("gpu, camera:2"). */
export const resourcesText = (hostId: string) =>
  all('SELECT name, slots FROM host_resources WHERE host_id = ? ORDER BY name', hostId).map((r) => (Number(r.slots) === 1 ? r.name : `${r.name}:${r.slots}`)).join(', ');

/** A sample saw a GPU: a host whose resources were never set gets gpu, one slot. */
function gpuSeen(hostId: string, stats: HostStats | null | undefined) {
  if (!stats?.gpus?.length) return;
  if (get('SELECT 1 FROM hosts WHERE id = ? AND resources_declared = 0', hostId)) run("INSERT OR IGNORE INTO host_resources (host_id, name, slots, created_at) VALUES (?, 'gpu', 1, ?)", hostId, now());
}

/** "gpu-box GPU", "buildbox heavy-job slot". */
export const resourceLabel = (hostName: string, resource: string) => `${hostName} ${resource === HEAVY ? 'heavy-job slot' : resource === 'gpu' ? 'GPU' : resource}`;

const heldCount = (hostId: string, resource: string) => Number(get('SELECT COUNT(*) AS n FROM host_claims WHERE host_id = ? AND resource = ?', hostId, resource)?.n ?? 0);
const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
const mins = (ms: number) => `${Math.max(1, Math.round(ms / 60_000))} min`;

/** Notes to agents about their grants and leases (runtime.ts sends them; tests record them). */
let hostNote: (agentId: string, text: string) => void = () => {};
export const onHostNote = (fn: (agentId: string, text: string) => void) => {
  hostNote = fn;
};
/** A note to an agent about its hosts (hostenforce.ts uses it too). */
export const tellAgent = (agentId: string, text: string) => hostNote(agentId, text);

/**
 * Lease enforcement (hostenforce.ts, runner only): `stats` sees each host stats round, `granted` a lease the queue just
 * granted (true when it resumed what Helm had paused for it, so the "your turn" note is not sent). Hooks, so hosts.ts
 * does not import it.
 */
let enforce: { stats: (hostId: string, stats: HostStats | null | undefined) => void; granted: (agentId: string, hostId: string, resource: string, claimId: string) => boolean } = { stats: () => {}, granted: () => false };
export const onEnforce = (hooks: typeof enforce) => {
  enforce = hooks;
};

/** An agent's place in the queue it waits in, if any: 1 for the head. */
export function queuePlace(agentId: string): { host_id: string; host_name: string; resource: string; place: number; label: string } | null {
  const q = get('SELECT q.*, h.name AS host_name FROM resource_queue q JOIN hosts h ON h.id = q.host_id WHERE q.agent_id = ? ORDER BY q.seq LIMIT 1', agentId);
  if (!q) return null;
  const place = Number(get('SELECT COUNT(*) AS n FROM resource_queue WHERE host_id = ? AND resource = ? AND seq <= ?', q.host_id, q.resource, q.seq)?.n ?? 1);
  return { host_id: q.host_id, host_name: q.host_name, resource: q.resource, place, label: resourceLabel(q.host_name, q.resource) };
}

/**
 * Where a task's agents wait in a queue, for its banner: the resource, place, who holds it (agent, task, project) and
 * the expected wait (what the holders' bound commands still need plus the parked commands ahead, per slot), or null
 * when something in it has no estimate.
 */
export function taskQueue(taskId: string): Row[] {
  return all('SELECT q.*, h.name AS host_name, a.name AS agent_name FROM resource_queue q JOIN hosts h ON h.id = q.host_id JOIN agents a ON a.id = q.agent_id WHERE q.task_id = ? ORDER BY q.seq', taskId).map(queueEntryView);
}

/** The same for every task of a project: the Work rows and Home. */
export function projectQueue(projectId: string): Row[] {
  return all('SELECT q.*, h.name AS host_name, a.name AS agent_name, t.title AS task_title FROM resource_queue q JOIN hosts h ON h.id = q.host_id JOIN agents a ON a.id = q.agent_id LEFT JOIN tasks t ON t.id = q.task_id WHERE q.project_id = ? ORDER BY q.seq', projectId).map(queueEntryView);
}

function queueEntryView(q: Row): Row {
  const place = Number(get('SELECT COUNT(*) AS n FROM resource_queue WHERE host_id = ? AND resource = ? AND seq <= ?', q.host_id, q.resource, q.seq)?.n ?? 1);
  const slots = hostResources(q.host_id).find((r) => r.name === q.resource)?.slots ?? 1;
  const holders = all(
    'SELECT c.id, c.agent_id, a.name AS agent_name, c.project_id, p.name AS project_name, t.id AS task_id, t.title AS task_title FROM host_claims c JOIN agents a ON a.id = c.agent_id JOIN projects p ON p.id = c.project_id LEFT JOIN tasks t ON t.id = COALESCE(c.task_id, a.task_id) WHERE c.host_id = ? AND c.resource = ? ORDER BY c.created_at',
    q.host_id, q.resource,
  );
  let wait: number | null = 0;
  for (const h of holders) {
    const cmd = get('SELECT started_at, estimate_ms FROM running_commands WHERE claim_id = ? AND ended_at IS NULL ORDER BY started_at LIMIT 1', h.id);
    if (!cmd?.estimate_ms) wait = null;
    else if (wait != null) wait += Math.max(0, Number(cmd.estimate_ms) - (now() - Number(cmd.started_at)));
  }
  for (const a of all('SELECT agent_id FROM resource_queue WHERE host_id = ? AND resource = ? AND seq < ?', q.host_id, q.resource, q.seq)) {
    const est = get("SELECT estimate_ms FROM parked_commands WHERE agent_id = ? AND host_id = ? AND resource = ? AND state = 'parked' ORDER BY parked_at LIMIT 1", a.agent_id, q.host_id, q.resource)?.estimate_ms;
    if (!est) wait = null;
    else if (wait != null) wait += Number(est);
  }
  const parked = get("SELECT label, command FROM parked_commands WHERE agent_id = ? AND host_id = ? AND resource = ? AND state = 'parked' ORDER BY parked_at LIMIT 1", q.agent_id, q.host_id, q.resource);
  const by = holders[0];
  return {
    id: q.id, task_id: q.task_id ?? null, task_title: q.task_title ?? null, agent_id: q.agent_id, agent_name: q.agent_name, host_id: q.host_id, host_name: q.host_name, resource: q.resource, label: resourceLabel(q.host_name, q.resource), place, asked_at: q.asked_at,
    activity: parked?.label || q.activity, parked: !!parked,
    wait_ms: wait == null ? null : Math.round(wait / Math.max(1, slots)),
    behind: by ? { agent_name: by.agent_name, project_id: by.project_id, project_name: by.project_name, task_id: by.task_id ?? null, task_title: by.task_title ?? null } : null,
  };
}

/** Leave every queue (granted something, released, or stopped). */
function leaveQueues(agentId: string, keep?: { hostId: string; resource: string }, everything = false) {
  const rows = all('SELECT id, host_id, resource FROM resource_queue WHERE agent_id = ?', agentId)
    .filter((q) => !keep || q.host_id !== keep.hostId || q.resource !== keep.resource)
    // A place Helm's own job waits in stays (it never holds-and-waits on the agent's behalf).
    .filter((q) => everything || !queueOwnUse(agentId, q.host_id, q.resource));
  for (const q of rows) {
    run('DELETE FROM resource_queue WHERE id = ?', q.id);
    parkedJobs.drop(agentId, q.host_id, q.resource);
  }
  if (rows.some((q) => q.resource === HEAVY) && !keep) heavyDropped(agentId);
  if (rows.length) hostsChanged([...new Set(rows.map((q) => String(q.host_id)))]);
  return rows.length;
}

/** Give the agent a lease on a resource (its claim on the host carries it). `auto`: taken by Helm for a command. Returns the claim's id. */
function grant(agent: Row, host: Row, resource: string, activity: string, leaseMs: number, auto = false): string {
  leaveQueues(agent.id);
  const heavy = resource === HEAVY ? 1 : 0;
  const mine = get('SELECT id FROM host_claims WHERE host_id = ? AND agent_id = ?', host.id, agent.id);
  const id = mine ? String(mine.id) : newId('claim');
  if (mine) {
    run('UPDATE host_claims SET activity = ?, updated_at = ?, heavy = ?, resource = ?, task_id = ?, lease_ms = ?, expires_at = ?, idle_since = NULL, auto = ? WHERE id = ?', activity, now(), heavy, resource, agent.task_id ?? null, leaseMs, now() + leaseMs, auto ? 1 : 0, id);
  } else {
    run(
      'INSERT INTO host_claims (id, host_id, agent_id, project_id, activity, created_at, updated_at, heavy, resource, task_id, lease_ms, expires_at, auto) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
      id, host.id, agent.id, agent.project_id, activity, now(), now(), heavy, resource, agent.task_id ?? null, leaseMs, now() + leaseMs, auto ? 1 : 0,
    );
  }
  if (heavy) heavyStarted(agent, host.id, projectHosts(agent.project_id).map((h) => h.id));
  touchProject(agent.project_id);
  hostsChanged([host.id]);
  return id;
}

/**
 * Commands Helm parked for an agent until a lease was free (hostjobs.ts): `start` runs the next one under the claim
 * (true if it did), `stop` ends an agent's (it stopped or was closed). Hooks, so hosts.ts does not import the runner's job code.
 */
let parkedJobs: {
  start: (agentId: string, hostId: string, resource: string, claimId: string) => boolean;
  stop: (agentId: string, everything?: boolean) => void;
  drop: (agentId: string, hostId: string, resource: string) => void;
  /** Whether a job is one of Helm's own (a tool run, a baseline): it outlives the agent it is filed under. */
  own: (jobId: string) => boolean;
} = { start: () => false, stop: () => {}, drop: () => {}, own: () => false };
export const onParkedJobs = (hooks: typeof parkedJobs) => {
  parkedJobs = hooks;
};

/** A queue place Helm's own job waits in: a parked own job of the agent for that host and resource. */
function queueOwnUse(agentId: string, hostId: string, resource: string): boolean {
  return all("SELECT id FROM parked_commands WHERE agent_id = ? AND host_id = ? AND resource = ? AND state = 'parked'", agentId, hostId, resource).some((p) => parkedJobs.own(p.id));
}
/** A claim Helm's own job runs under, or that one of its parked own jobs will run under. */
function claimOwnUse(c: Row): boolean {
  if (all('SELECT id FROM running_commands WHERE claim_id = ? AND ended_at IS NULL', c.id).some((r) => parkedJobs.own(r.id))) return true;
  return !!c.resource && queueOwnUse(c.agent_id, c.host_id, c.resource);
}

/** While a slot of the resource is free, the head of its queue gets it and is told. */
function grantNext(hostId: string, resource: string) {
  const host = getHost(hostId);
  if (!host) return;
  const slots = hostResources(hostId).find((r) => r.name === resource)?.slots ?? 0;
  while (heldCount(hostId, resource) < slots) {
    const head = get('SELECT * FROM resource_queue WHERE host_id = ? AND resource = ? ORDER BY seq LIMIT 1', hostId, resource);
    if (!head) return;
    run('DELETE FROM resource_queue WHERE id = ?', head.id);
    const agent = getAgent(head.agent_id);
    if (!agent || (ENDED.includes(agent.status) && !queueOwnUse(agent.id, hostId, resource))) continue;
    const claimId = grant(agent, host, resource, head.activity, Number(head.lease_ms), !!head.auto);
    // A command Helm parked for this turn starts now, with no turn of the agent's; it hears when it ends.
    if (parkedJobs.start(agent.id, host.id, resource, claimId)) continue;
    if (enforce.granted(agent.id, host.id, resource, claimId)) continue;
    const label = resourceLabel(host.name, resource);
    hostNote(
      agent.id,
      `<helm-note kind="host">Your turn: you hold ${label} now (${head.activity}), a lease of ${mins(Number(head.lease_ms))}. Start the job${host.is_local ? '' : ` (${sshCommand(host)})`} now, in the background; the lease is renewed while it runs. Release it with release_host as soon as you are done: after ${mins(LEASE_IDLE_MS)} with nothing running it ends by itself.</helm-note>`,
    );
  }
}

/** A claim ends: its lease (if any) goes to the next in line. `why`: told to the holder (expiry, idle). */
function endClaim(c: Row, why: string | null) {
  run('DELETE FROM host_claims WHERE id = ?', c.id);
  if (c.heavy || c.resource === HEAVY) heavyEnded(c.agent_id, c.host_id);
  touchProject(c.project_id);
  hostsChanged([c.host_id]);
  const host = getHost(c.host_id);
  if (why && host && c.resource) {
    const next = get('SELECT 1 FROM resource_queue WHERE host_id = ? AND resource = ?', c.host_id, c.resource);
    hostNote(c.agent_id, `<helm-note kind="host">Your lease on ${resourceLabel(host.name, c.resource)} ended: ${why}. ${next ? 'It went to the next in line. ' : ''}Claim it again with claim_host if you still need it.</helm-note>`);
  }
  if (c.resource) grantNext(c.host_id, c.resource);
}

// A command bound to a lease ended. A claim_host lease stays (it covers several commands) and is swept like any other;
// one Helm took for the command runs the agent's next parked command, or ends once nothing runs under it.
onCommandClaimEnd((claimId) => {
  const c = get('SELECT * FROM host_claims WHERE id = ?', claimId);
  if (!c) return;
  hostsChanged([c.host_id]);
  if (!c.auto || get('SELECT 1 FROM running_commands WHERE claim_id = ? AND ended_at IS NULL', c.id)) return;
  if (!parkedJobs.start(c.agent_id, c.host_id, c.resource, c.id)) endClaim(c, null);
});

/** Whether an agent has anything running: a turn, a command of its session, or a subagent. */
function agentActive(agentId: string, status: string): boolean {
  if (status === 'working') return true;
  if (get('SELECT 1 FROM running_commands WHERE session_agent_id = ? AND ended_at IS NULL AND started_at > ?', agentId, now() - 2 * 3600_000)) return true;
  return !!get("SELECT 1 FROM agents WHERE parent_id = ? AND role_id = 'subagent' AND status = 'working'", agentId);
}

/**
 * Once a minute (runner): renew leases with a bound command running, end idle and expired ones, drop queue places of
 * agents that ended, and grant what is free.
 */
export function sweepLeases() {
  for (const c of all('SELECT c.*, a.status AS agent_status FROM host_claims c JOIN agents a ON a.id = c.agent_id WHERE c.resource IS NOT NULL ORDER BY c.created_at')) {
    if (ENDED.includes(c.agent_status) && !claimOwnUse(c)) {
      endClaim(c, null);
      continue;
    }
    const lease = Number(c.lease_ms ?? LEASE_DEFAULT_MIN * 60_000);
    // A job Helm supervises (hostjobs.ts) keeps its lease past two hours: its own ceiling stops it.
    const bound = !!get('SELECT 1 FROM running_commands WHERE claim_id = ? AND ended_at IS NULL AND (started_at > ? OR helm_run = 1)', c.id, now() - 2 * 3600_000);
    const active = bound || agentActive(c.agent_id, c.agent_status);
    let expires = c.expires_at == null ? now() + lease : Number(c.expires_at);
    if (bound) expires = Math.max(expires, now() + lease);
    const idleSince = active ? null : c.idle_since == null ? now() : Number(c.idle_since);
    if (idleSince != null && now() - idleSince >= LEASE_IDLE_MS) {
      endClaim(c, `you had nothing running for ${mins(LEASE_IDLE_MS)}`);
      continue;
    }
    if (now() >= expires) {
      endClaim(c, `its ${mins(lease)} ran out`);
      continue;
    }
    run('UPDATE host_claims SET expires_at = ?, idle_since = ? WHERE id = ?', expires, idleSince, c.id);
  }
  for (const q of all('SELECT q.id, q.agent_id, q.resource, a.status FROM resource_queue q LEFT JOIN agents a ON a.id = q.agent_id')) {
    if (!q.status || ENDED.includes(q.status)) leaveQueues(q.agent_id);
  }
  for (const s of all('SELECT DISTINCT host_id, resource FROM resource_queue')) grantNext(s.host_id, s.resource);
}

/**
 * Claim a host, optionally a resource on it (`heavy` is the heavy-job slot). A resource is a lease: granted at once
 * when free, else the agent joins its queue (an ok answer saying its place). See "resources, the queue and leases".
 */
export function claimHost(agentId: string, ref: string, activity: string, heavy = false, opts: { resource?: string; leaseMinutes?: number; auto?: boolean; own?: boolean } = {}): { ok: string; queued?: boolean } | { error: string } {
  const agent = getAgent(agentId);
  if (!agent) return { error: 'No such agent.' };
  const host = findProjectHost(agent.project_id, ref);
  if (!host) return { error: `"${ref}" is not one of this project's hosts. Call list_hosts to see them.` };
  if (host.exclusive) {
    const held = claimsFor([host.id]).find((c) => c.agent_id !== agentId);
    if (held) {
      const where = held.project_id === agent.project_id ? '' : ` on the project "${held.project_name}"`;
      return {
        error: `${host.name} is one agent at a time and is held by "${held.agent_name}"${where} since ${since(held.created_at)}, for: ${held.activity}. Do not use it until it is released; work on something else meanwhile, or ask your manager or the user if you are blocked.`,
      };
    }
  }
  const resource = opts.resource?.trim() ? opts.resource.trim().toLowerCase() : heavy ? HEAVY : null;
  if (!resource) {
    const mine = get('SELECT id FROM host_claims WHERE host_id = ? AND agent_id = ?', host.id, agentId);
    if (mine) run('UPDATE host_claims SET activity = ?, updated_at = ? WHERE id = ?', activity, now(), mine.id);
    else run('INSERT INTO host_claims (id, host_id, agent_id, project_id, activity, created_at, updated_at) VALUES (?,?,?,?,?,?,?)', newId('claim'), host.id, agentId, agent.project_id, activity, now(), now());
    touchProject(agent.project_id);
    hostsChanged([host.id]);
    return { ok: mine ? `Updated your activity on ${host.name}.` : `You hold ${host.name}${host.is_local ? '' : ` (${sshCommand(host)})`}. Release it with release_host when you are done.` };
  }
  const res = hostResources(host.id).find((r) => r.name === resource);
  if (!res) return { error: `${host.name} has no "${resource}". Its shared resources: ${hostResources(host.id).map((r) => r.name).join(', ')}.` };
  const label = resourceLabel(host.name, resource);
  const leaseMs = Math.min(LEASE_MAX_MIN, Math.max(1, Math.round(opts.leaseMinutes ?? LEASE_DEFAULT_MIN))) * 60_000;
  // Already yours: a new activity and a fresh lease.
  const mine = get('SELECT id FROM host_claims WHERE host_id = ? AND agent_id = ? AND resource = ?', host.id, agentId, resource);
  if (mine) {
    // Asked for with claim_host, it is the agent's lease from now on (not released when a command ends).
    run('UPDATE host_claims SET activity = ?, updated_at = ?, lease_ms = ?, expires_at = ?, idle_since = NULL WHERE id = ?', activity, now(), leaseMs, now() + leaseMs, mine.id);
    if (!opts.auto) run('UPDATE host_claims SET auto = 0 WHERE id = ?', mine.id);
    hostsChanged([host.id]);
    return { ok: `You hold ${label}; the lease runs ${mins(leaseMs)} from now.` };
  }
  const queued = Number(get('SELECT COUNT(*) AS n FROM resource_queue WHERE host_id = ? AND resource = ? AND agent_id != ?', host.id, resource, agentId)?.n ?? 0);
  const free = heldCount(host.id, resource) < res.slots && queued === 0;
  if (!free) {
    // No hold-and-wait: a holder never waits, so no two holders wait on each other.
    // Helm's own jobs (opts.own) never hold-and-wait on the agent's behalf: what they hold ends with them.
    const held = opts.own ? undefined : all('SELECT c.*, h.name FROM host_claims c JOIN hosts h ON h.id = c.host_id WHERE c.agent_id = ? AND c.resource IS NOT NULL ORDER BY c.created_at', agentId).find((c) => !claimOwnUse(c));
    if (held) {
      return {
        error: `You hold ${resourceLabel(held.name, held.resource)}, and ${label} is taken, so you would wait while holding it: two holders waiting on each other is how projects deadlock, so Helm refuses. Finish and release_host ${held.name} first, then claim ${label}: you join its queue.`,
      };
    }
    const inLine = get('SELECT id FROM resource_queue WHERE host_id = ? AND resource = ? AND agent_id = ?', host.id, resource, agentId);
    leaveQueues(agentId, { hostId: host.id, resource });
    if (inLine) {
      run('UPDATE resource_queue SET activity = ?, lease_ms = ?, task_id = ? WHERE id = ?', activity, leaseMs, agent.task_id ?? null, inLine.id);
      if (!opts.auto) run('UPDATE resource_queue SET auto = 0 WHERE id = ?', inLine.id);
    } else {
      const seq = Number(get('SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM resource_queue')?.n ?? 1);
      run('INSERT INTO resource_queue (id, host_id, resource, agent_id, project_id, task_id, activity, lease_ms, asked_at, seq, auto) VALUES (?,?,?,?,?,?,?,?,?,?,?)', newId('rq'), host.id, resource, agentId, agent.project_id, agent.task_id ?? null, activity, leaseMs, now(), seq, opts.auto ? 1 : 0);
    }
    if (resource === HEAVY) heavyAsked(agent);
    touchProject(agent.project_id);
    hostsChanged([host.id]);
    const place = queuePlace(agentId)!.place;
    const holder = get('SELECT a.name, p.name AS project, c.expires_at FROM host_claims c JOIN agents a ON a.id = c.agent_id JOIN projects p ON p.id = c.project_id WHERE c.host_id = ? AND c.resource = ? ORDER BY c.expires_at LIMIT 1', host.id, resource);
    const others = resource === HEAVY ? freeForHeavy(agent.project_id).filter((h) => h.id !== host.id) : [];
    return {
      queued: true,
      ok:
        `Queued for ${label}: ${ordinal(place)} in line${holder ? ` (held by "${holder.name}" of ${holder.project}${holder.expires_at ? `, lease ends in ${mins(Number(holder.expires_at) - now())}` : ''})` : ''}. ` +
        `Helm grants it to you and tells you when your turn comes: do light work meanwhile, and never arrange a loan or hand-back with other agents or projects. release_host ${host.name} leaves the queue.` +
        (others.length ? ` Free for a heavy job now: ${others.map((h) => h.name).join(', ')}; claiming one of those instead leaves this queue.` : '') +
        (resource === HEAVY ? '' : freeElsewhere(agent.project_id, host.id, resource)),
    };
  }
  grant(agent, host, resource, activity, leaseMs, !!opts.auto);
  return {
    ok: `You hold ${label}${host.is_local ? '' : ` (${sshCommand(host)})`}, a lease of ${mins(leaseMs)}. Start the job now, in the background; the lease is renewed while it runs. Release it with release_host as soon as you are done: after ${mins(LEASE_IDLE_MS)} with nothing running it ends by itself.`,
  };
}

/** Hosts of the project with the heavy slot free (and reachable), for a queued answer to point at. */
function freeForHeavy(projectId: string): Row[] {
  return projectHosts(projectId).filter((h) => (h.is_local || h.check_state === 'online') && heldCount(h.id, HEAVY) === 0 && !get('SELECT 1 FROM resource_queue WHERE host_id = ? AND resource = ?', h.id, HEAVY));
}

/**
 * The project's other hosts where `resource` (a GPU) is free now (declared, reachable, a slot unheld, nobody queued),
 * as a hint for an agent waiting for it on `hostId`: where, and how to run there. '' when there is none.
 */
export function freeElsewhere(projectId: string, hostId: string, resource: string): string {
  const free = projectHosts(projectId).filter(
    (h) =>
      h.id !== hostId &&
      (h.is_local || h.check_state === 'online') &&
      heldCount(h.id, resource) < (hostResources(h.id).find((r) => r.name === resource)?.slots ?? 0) &&
      !get('SELECT 1 FROM resource_queue WHERE host_id = ? AND resource = ?', h.id, resource),
  );
  if (!free.length) return '';
  const where = free.map((h) => `${resourceLabel(h.name, resource)}${h.is_local ? '' : ` (${sshCommand(h)})`}`).join(', ');
  return (
    ` Free now: ${where}. If the job can run there, run it there instead: in a workspace of its own there (host_workspace), through its runner, with HELM_RESOURCE=${resource} HELM_HOST=${free[0].name} before the ssh, so Helm takes that lease for it.` +
    ` Taking it leaves this queue (and drops anything Helm parked for you in it).`
  );
}

/** Release one host (or leave its queue), or with no ref every host the agent holds. */
export function releaseHost(agentId: string, ref?: string): { ok: string } | { error: string } {
  const agent = getAgent(agentId);
  if (!agent) return { error: 'No such agent.' };
  if (!ref) {
    const left = leaveQueues(agentId);
    const n = releaseAgentClaims(agentId);
    return { ok: n ? `Released ${n} ${n === 1 ? 'host' : 'hosts'}.` : left ? 'You left the queue.' : 'You held no hosts.' };
  }
  const claim = get('SELECT c.*, h.name FROM host_claims c JOIN hosts h ON h.id = c.host_id WHERE c.agent_id = ? AND (h.id = ? OR h.name = ?)', agentId, ref.trim(), ref.trim());
  if (!claim) {
    const q = all('SELECT q.id, q.resource, h.name FROM resource_queue q JOIN hosts h ON h.id = q.host_id WHERE q.agent_id = ? AND (h.id = ? OR h.name = ?)', agentId, ref.trim(), ref.trim());
    if (q.length) {
      leaveQueues(agentId);
      touchProject(agent.project_id);
      return { ok: `You left the queue for ${resourceLabel(q[0].name, q[0].resource)}.` };
    }
    return { error: `You do not hold "${ref}".` };
  }
  endClaim(claim, null);
  return { ok: `Released ${claim.name}.` };
}

/**
 * Drops every claim and queue place an agent holds. Called when it is closed, stopped, completes or errors. Helm's own
 * jobs filed under it (a tool run, a baseline) keep running with their claims and queue places, unless `everything`
 * (the user stopped the project).
 */
export function releaseAgentClaims(agentId: string, everything = false): number {
  parkedJobs.stop(agentId, everything);
  heavyDropped(agentId);
  leaveQueues(agentId, undefined, everything);
  const held = all('SELECT * FROM host_claims WHERE agent_id = ?', agentId).filter((c) => everything || !claimOwnUse(c));
  for (const c of held) endClaim(c, null);
  return held.length;
}

/** A supervised job Helm stopped (hostjobs.ts): the lease it ran under ends, whether Helm or claim_host took it. */
export function endLease(claimId: string) {
  const c = get('SELECT * FROM host_claims WHERE id = ?', claimId);
  if (!c || get('SELECT 1 FROM running_commands WHERE claim_id = ? AND ended_at IS NULL', c.id)) return;
  // Helm's own claim runs the agent's next parked command first, as when a command ends.
  if (c.auto && parkedJobs.start(c.agent_id, c.host_id, c.resource, c.id)) return;
  endClaim(c, null);
}

// ---------- what agents are told ----------

function stateText(h: Row): string {
  if (h.is_local) return 'this machine';
  const load = h.load ? `, load ${h.load.split(' ')[0]}${h.cpus ? ` on ${h.cpus} cores` : ''}` : '';
  switch (h.check_state) {
    case 'online':
      return `online${load}`;
    case 'login':
      return `reachable but SSH login fails: ${h.check_error}`;
    case 'offline':
      return `unreachable: ${h.check_error}`;
    default:
      return 'not checked yet';
  }
}

/** The list_hosts tool's answer. */
export function hostsText(projectId: string, agentId: string): string {
  const hosts = projectHostViews(projectId);
  return hosts
    .map((h) => {
      const lines = [`## ${h.name}${h.is_local ? ' (local: you run here)' : ''} — ${stateText(h)}`];
      lines.push(h.is_local ? 'reach: you are already on it; no SSH needed' : `reach: ${sshCommand(h)}`);
      if (h.purpose) lines.push(`purpose: ${h.purpose}`);
      if (h.exclusive) lines.push('one agent at a time: claim it before use; a claim by anyone else means wait');
      if (h.claims.length) {
        lines.push('on it now:');
        for (const c of h.claims as ClaimView[]) {
          const who = c.agent_id === agentId ? 'you' : `"${c.agent_name}"${c.project_id === projectId ? '' : ` (project "${c.project_name}")`}`;
          const lease = c.resource ? `, holds ${resourceLabel(h.name, c.resource)}${c.expires_at ? ` (lease ${mins(Number(c.expires_at) - now())} left)` : ""}` : "";
          lines.push(`- ${who}, since ${since(c.created_at)}${lease}: ${c.activity}`);
        }
      } else lines.push('on it now: nobody');
      for (const r of h.resources as Row[]) {
        if (r.name === HEAVY && !r.queue.length) continue;
        lines.push(`${r.name === HEAVY ? "heavy-job slot" : r.name} (${r.slots} ${r.slots === 1 ? "slot" : "slots"}): ${r.holders.length ? `${r.holders.length} held` : "free"}${r.queue.length ? `, ${r.queue.length} queued${(r.queue as QueueView[]).some((q) => q.agent_id === agentId) ? " (you among them)" : ""}` : ""}`);
      }
      if (h.notes.trim()) lines.push(`notes:\n${h.notes.trim()}`);
      return lines.join('\n');
    })
    .join('\n\n');
}

/** A section of the system prompt, only when the project has hosts besides this machine. */
export function hostsPromptSection(projectId: string): string {
  const remote = projectHosts(projectId).filter((h) => !h.is_local);
  const project = get('SELECT * FROM projects WHERE id = ?', projectId)!;
  const shared = [sharedBuildPrompt(project), compileCachePrompt(project)].filter(Boolean).join('\n');
  if (!remote.length) return shared ? `# Builds\n${shared}` : '';
  const slots = remote.filter((h) => usesSlot(h, projectId));
  return [
    `# Hosts`,
    `Besides this machine, the project can use these hosts over SSH (keys are already set up; never ask for or store passwords):`,
    ...remote.map((h) => `- ${h.name}: \`${sshCommand(h)}\`${platformOf(h) !== 'linux' ? ` (${platformOf(h) === 'macos' ? 'macOS' : 'Windows'})` : ''}${h.purpose ? ` — ${h.purpose}` : ''}${h.exclusive ? ' (one agent at a time)' : ''}`),
    `Work on a host goes in a clean workspace of its own: host_workspace gives you a fresh folder there with the project's code at a commit, and a runner, .helm/run, that runs a command in it with no login shell or profile and a minimal environment (the user's settings and earlier runs do not leak in). Run everything there through its runner with the command on stdin (\`ssh <host> <workspace>/.helm/run <<'HELM'\` … \`HELM\`: the host's own login shell never parses it), never in the host's home or elsewhere; when the job ends call host_workspace_end with the files to bring back (it removes the workspace, or keeps it a day if the job failed). On Windows the runner is .helm/run.ps1 (host_workspace says how to call it) and commands are PowerShell.`,
    ...(slots.length ? [`On ${slots.map((h) => h.name).join(', ')}, jobs use the project's build slot: the same folder every time, its code reset to your commit and its build folders kept, so builds are incremental. One job at a time: end yours with host_workspace_end as soon as it is done; if the slot is busy, Helm tells you when it frees (pass fresh: true only when a clean build is the point).`] : []),
    ...(shared ? [shared] : []),
    `Before you run anything on a host, claim it with claim_host and a one-line activity ("running the Android test suite"). Call claim_host again when the activity changes, and release_host when you are done. The dashboard shows the user who is on which machine from these claims. A host marked one agent at a time refuses your claim while someone else holds it: do not use it then. A heavy command needs no claim: Helm claims the heavy slot (or the HELM_RESOURCE it names) for it, parks it while the slot is taken and runs it on your turn, and frees the slot when it ends. claim_host heavy: true or resource is a lease for a series of jobs, or a place in one queue shared by every project; Helm wakes you with the grant. Helm watches the GPUs: a process of yours on one without its lease gets the lease when free, and is paused (you queued) when taken, so claim the GPU before GPU work. A command parked for the GPU that never uses it: run it with HELM_RESOURCE=none before it (each mark is logged, and a GPU process from it is still caught). Never arrange loans, hand-backs or watches for a host with other agents or projects. Your claims are dropped automatically when you finish your task, are stopped, closed or hit an error; claim again after resuming. This list was read when your session started and may be stale; list_hosts shows the current hosts, their state, notes and who is on them.`,
  ].join('\n');
}

// ---------- health checks ----------

const CHECK_EVERY_MS = 60_000;
const CHECK_TIMEOUT_MS = 20_000;

const checking = new Set<string>();
const children = new Set<ChildProcess>();
let timer: NodeJS.Timeout | null = null;
let stopped = false;

type CheckResult = { state: 'online' | 'offline' | 'login'; error: string; load: string; cpus: number | null; stats?: HostStats | null; platform?: Platform };

/** The collector's output as a check result: its load and core count, and the stats (hoststats.ts). */
function withStats(out: string, windows: boolean): Pick<CheckResult, 'load' | 'cpus' | 'stats'> {
  const stats = windows ? parseWindowsStats(out) : parseUnixStats(out);
  return { load: stats.load, cpus: stats.cpus, stats };
}

const LOGIN_FAILED = /permission denied|host key verification failed|too many authentication failures|authentication failed|no supported authentication|remote host identification has changed|account (is )?(locked|expired)|password change required/i;

type Collected = { code: number | null; out: string; err: string; timedOut: boolean; spawnError?: Error };

/**
 * One SSH round running a platform's collector (hoststats.ts). Unix reads it from stdin with sh, so the login shell
 * (fish, zsh) never parses it; Windows gets one encoded PowerShell command. OpenSSH's notices are stripped.
 */
function collect(host: Row, windows: boolean): Promise<Collected> {
  return new Promise((resolve) => {
    const args = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=2', '-T'];
    if (windows) args.push('-n');
    if (host.port) args.push('-p', String(host.port));
    args.push('--', host.ssh_target, windows ? windowsScript(host.work_root ?? '') : 'sh -s');
    let out = '';
    let err = '';
    let timedOut = false;
    const child = spawn('ssh', args, { stdio: [windows ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    children.add(child);
    if (!windows) {
      child.stdin!.on('error', () => {});
      child.stdin!.end(unixScript(host.work_root ?? '', runnerPath(host)));
    }
    const kill = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, CHECK_TIMEOUT_MS);
    child.stdout!.on('data', (d) => (out = (out + d).slice(-4000)));
    child.stderr!.on('data', (d) => (err = (err + d).slice(-4000)));
    let done = false;
    const finish = (code: number | null, spawnError?: Error) => {
      if (done) return;
      done = true;
      clearTimeout(kill);
      children.delete(child);
      resolve({ code, out: stripSshNoise(out), err: stripSshNoise(err), timedOut, spawnError });
    };
    child.on('error', (e) => finish(null, e));
    child.on('close', (code) => finish(code));
  });
}

/**
 * The health check: the stored platform's collector first; when the answer shows another platform (cmd.exe not
 * knowing `sh`, uname from a host stored as Windows), that platform's collector runs too and the result carries the
 * platform found, which checkHost saves. An answer that shows no platform at all is an error, not "online".
 */
async function sshCheck(host: Row): Promise<CheckResult> {
  if (sshTargetError(host.ssh_target)) return { state: 'offline', error: 'Invalid SSH address.', load: '', cpus: null };
  const stored = platformOf(host);
  let windows = stored === 'windows';
  let r = await collect(host, windows);
  let found = r.code === 255 || r.timedOut || r.spawnError ? null : detectPlatform(r.out, r.err);
  if (!found && windows && !r.timedOut && !r.spawnError && r.code !== 255 && r.code !== 0) {
    // PowerShell did not run (a Unix shell: "powershell: command not found"): try the Unix collector.
    const u = await collect(host, false);
    const f = detectPlatform(u.out, u.err);
    if (f && f !== 'windows') ((r = u), (found = f), (windows = false));
  } else if (found && (found === 'windows') !== windows) {
    if (stopped) return { state: 'offline', error: '', load: '', cpus: null };
    windows = found === 'windows';
    r = await collect(host, windows);
    const again = r.code === 255 || r.timedOut ? null : detectPlatform(r.out, r.err);
    if (again && again !== found) found = null;
  }
  const message = (r.spawnError?.message ?? r.err)
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .join(' ')
    .slice(0, 300);
  const platform = found && found !== stored ? found : undefined;
  if (r.spawnError) return { state: 'offline', error: `Could not run ssh: ${message}`, load: '', cpus: null };
  if (r.timedOut) return { state: 'offline', error: `No answer within ${CHECK_TIMEOUT_MS / 1000} s.`, load: '', cpus: null };
  if (r.code === 255) {
    if (LOGIN_FAILED.test(message)) return { state: 'login', error: message, load: '', cpus: null };
    return { state: 'offline', error: message || 'ssh failed without a message.', load: '', cpus: null };
  }
  // Logged in, but no collector answered in a way that shows the platform: say so instead of "online".
  if (!found) return { state: 'offline', error: `Could not tell the host's platform${message ? `: ${message}` : '.'}`, load: '', cpus: null };
  if (r.code === 0) return { state: 'online', error: '', ...withStats(r.out, windows), platform };
  // Anything but 0 and 255 came from the remote command after a successful login.
  return { state: 'online', error: message ? `Load command failed: ${message}` : '', ...withStats(r.out, windows), platform };
}

/** This machine: the same Unix collector, run with sh; the load and cores from Node if it fails. */
function localCheck(host: Row): Promise<CheckResult> {
  const fallback: CheckResult = { state: 'online', error: '', load: loadavg().map((n) => n.toFixed(2)).join(' '), cpus: cpus().length, stats: null };
  return new Promise((resolve) => {
    let out = '';
    const child = spawn('sh', ['-s'], { stdio: ['pipe', 'pipe', 'ignore'] });
    children.add(child);
    const kill = setTimeout(() => child.kill('SIGKILL'), CHECK_TIMEOUT_MS);
    child.stdout.on('data', (d) => (out = (out + d).slice(-8000)));
    child.stdin.on('error', () => {});
    child.stdin.end(unixScript(host.work_root ?? ''));
    const done = () => {
      clearTimeout(kill);
      children.delete(child);
      const s = withStats(out, false);
      resolve({ ...fallback, load: s.load || fallback.load, cpus: s.cpus ?? fallback.cpus, stats: s.stats });
    };
    child.on('error', () => {
      clearTimeout(kill);
      children.delete(child);
      resolve(fallback);
    });
    child.on('close', done);
  });
}

/** Check one host now. Resolves at once if a check of it is already running. */
export async function checkHost(hostId: string, announce = false): Promise<void> {
  if (checking.has(hostId) || stopped) return;
  const host = getHost(hostId);
  if (!host) return;
  checking.add(hostId);
  // Lets an open Hosts page show that a requested check is running.
  if (announce && !host.is_local) bus.publish({ type: 'hosts' });
  try {
    const res = host.is_local ? await localCheck(host) : await sshCheck(host);
    if (stopped) return;
    const current = getHost(hostId);
    // Deleted, or its address changed while the check ran.
    if (!current || current.ssh_target !== host.ssh_target || current.port !== host.port) return;
    // Stats: the last sample while online; offline, the old ones are dropped (nothing current to show).
    run('UPDATE hosts SET check_state = ?, check_error = ?, load = ?, cpus = ?, stats = ?, checked_at = ? WHERE id = ?', res.state, res.error, res.load, res.cpus, res.state === 'online' && res.stats ? JSON.stringify(res.stats) : null, now(), hostId);
    // The platform the host answered as (sshCheck): every later command (hostwork.ts) picks its form from it.
    if (res.platform && res.platform !== current.platform) run('UPDATE hosts SET platform = ?, updated_at = ? WHERE id = ?', res.platform, now(), hostId);
    if (res.state === 'online') gpuSeen(hostId, res.stats);
    if (res.state === 'online') {
      try {
        enforce.stats(hostId, res.stats);
      } catch (err) {
        console.error('GPU lease enforcement failed:', err);
      }
    }
    // Projects show the state but not the load, so only a change of state concerns them.
    if (current.check_state !== res.state || current.check_error !== res.error || res.platform) hostsChanged([hostId]);
    else bus.publish({ type: 'hosts' });
  } finally {
    checking.delete(hostId);
  }
}

/**
 * The Hosts page, while open and visible, asks for a sample about every SAMPLE_EVERY_MS (POST /api/hosts/sample);
 * nothing samples on a timer for it, so the extra sampling stops when no one has the page open and the once-a-minute
 * check is all that runs. Asks closer together than this (two open pages) share one sample.
 */
export const SAMPLE_EVERY_MS = 15_000;
let lastSample = 0;
export function sampleForPage(): boolean {
  if (stopped || Date.now() - lastSample < SAMPLE_EVERY_MS - 3_000) return false;
  lastSample = Date.now();
  checkAll();
  return true;
}

export function checkAll() {
  for (const h of all('SELECT id FROM hosts')) void checkHost(h.id);
}

export function startHealthChecks() {
  localHost();
  stopped = false;
  checkAll();
  timer = setInterval(checkAll, CHECK_EVERY_MS);
  sweepTimer = setInterval(() => {
    try {
      sweepLeases();
    } catch (err) {
      console.error("Lease sweep failed:", err);
    }
  }, CHECK_EVERY_MS);
}
let sweepTimer: NodeJS.Timeout | null = null;

export function stopHealthChecks() {
  stopped = true;
  if (timer) clearInterval(timer);
  timer = null;
  if (sweepTimer) clearInterval(sweepTimer);
  sweepTimer = null;
  for (const c of children) c.kill('SIGKILL');
  children.clear();
}

/** Used when the server starts: an agent left stopped or finished holds nothing. */
export function releaseStaleClaims() {
  run("DELETE FROM host_claims WHERE agent_id IN (SELECT id FROM agents WHERE status IN ('closed', 'done', 'interrupted', 'error'))");
  run("DELETE FROM resource_queue WHERE agent_id NOT IN (SELECT id FROM agents WHERE status NOT IN ('closed', 'done', 'interrupted', 'error'))");
  for (const s of all("SELECT DISTINCT host_id, resource FROM resource_queue")) grantNext(s.host_id, s.resource);
}



// ---------- machine facts (note_knowledge host) ----------

/**
 * A host's notes are its "this machine" note: what an agent of any project should know there (a missing tool, a shell
 * quirk, which GPU to use). The user writes them on the Hosts page; agents add a fact as one line "- **Title**: text"
 * with note_knowledge host, the same title replacing its line. Agents may grow them to MACHINE_NOTE_MAX characters.
 */
export const MACHINE_NOTE_MAX = 1500;

const factTitle = (line: string) => /^- \*\*(.+?)\*\*:/.exec(line)?.[1]?.trim().toLowerCase() ?? null;

/** The notes with the fact added, or its line replaced (same title). */
export function mergeMachineFact(notes: string, title: string, text: string): { notes: string; replaced: boolean } {
  const line = `- **${title}**: ${text.replace(/\s*\n\s*/g, ' ').trim()}`;
  const t = notes.replace(/\r\n/g, '\n').trim();
  const lines = t ? t.split('\n') : [];
  const i = lines.findIndex((l) => factTitle(l) === title.trim().toLowerCase());
  if (i >= 0) {
    lines[i] = line;
    return { notes: lines.join('\n'), replaced: true };
  }
  return { notes: [...lines, line].join('\n'), replaced: false };
}

/** Record a checked fact (knowledge.ts checkNote) in a host's notes. */
export function addMachineFact(host: Row, title: string, text: string): { ok: string } | { error: string } {
  const { notes, replaced } = mergeMachineFact(String(host.notes ?? ''), title, text);
  if (notes.length > MACHINE_NOTE_MAX) {
    const titles = String(host.notes ?? '').split('\n').map((l) => /^- \*\*(.+?)\*\*:/.exec(l)?.[1]).filter(Boolean);
    return {
      error: `Not recorded: ${host.name}'s note would be ${notes.length} characters, over ${MACHINE_NOTE_MAX}. Keep it one short note: fold this fact into a line it belongs with by giving that line's title (${titles.length ? titles.map((t) => `"${t}"`).join(', ') : 'none yet'}) and the merged text.`,
    };
  }
  updateHost(host, { notes });
  hostsChanged([host.id]);
  return { ok: `${replaced ? 'Updated' : 'Added'} "${title}" in ${host.name}'s notes (${notes.length}/${MACHINE_NOTE_MAX} characters). Agents of every project get them; builders started there have them first in their brief.` };
}

/** A cancelled own job's queue place goes, when no other parked own job of the agent waits in it. */
export function leaveOwnQueue(agentId: string, hostId: string, resource: string) {
  if (queueOwnUse(agentId, hostId, resource)) return;
  run('DELETE FROM resource_queue WHERE agent_id = ? AND host_id = ? AND resource = ?', agentId, hostId, resource);
  hostsChanged([hostId]);
}
