import { createHash } from 'node:crypto';
import { all, db, get, now, run } from './db.ts';
import type { Row } from './db.ts';
import { touchProject } from './store.ts';

/**
 * Baselines: a project's expensive measurements of a commit (perf runs, render tests), run once per commit and
 * conditions and reused by every task (baselines.ts runs them; this module is the store, shared with the API).
 *
 * - A recipe (set_baseline, or the user in Setup): name, kind (perf or render), the command (run in the workspace's src/,
 *   or a folder of it), the host, how many runs, how its output becomes numbers (perf: a pattern) or images (render:
 *   the paths to bring back), and settings (free text that is part of the conditions). At most MAX_RECIPES a project.
 * - A run is keyed by its conditions: commit, host, the host's GPU and driver (hoststats.ts gpu_info), the recipe's hash
 *   (everything that changes what it measures) and its settings. A perf result also goes stale after FRESH_MS.
 * - Asks (get_baseline) join the run of their key: one run however many tasks ask; each asker is told when it ends.
 */

db.exec(`CREATE TABLE IF NOT EXISTS baseline_recipes (
  project_id TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  command TEXT NOT NULL,
  host TEXT NOT NULL DEFAULT '',
  folder TEXT NOT NULL DEFAULT '',
  runs INTEGER NOT NULL DEFAULT 1,
  pattern TEXT NOT NULL DEFAULT '',
  files TEXT NOT NULL DEFAULT '[]',
  settings TEXT NOT NULL DEFAULT '',
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, name)
);
CREATE TABLE IF NOT EXISTS baseline_runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  name TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  host_id TEXT NOT NULL,
  gpu TEXT NOT NULL DEFAULT '',
  driver TEXT NOT NULL DEFAULT '',
  recipe_hash TEXT NOT NULL,
  settings TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  result TEXT,
  error TEXT,
  workspace_id TEXT,
  job_id TEXT,
  previews TEXT NOT NULL DEFAULT '[]',
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS baseline_runs_key ON baseline_runs(project_id, name, commit_sha);
CREATE TABLE IF NOT EXISTS baseline_asks (
  run_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  task_id TEXT,
  at INTEGER NOT NULL,
  told INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (run_id, agent_id)
);
CREATE INDEX IF NOT EXISTS baseline_asks_task ON baseline_asks(task_id);`);

export const KINDS = ['perf', 'render'] as const;
export type Kind = (typeof KINDS)[number];
export const MAX_RECIPES = 8;
export const MAX_RUNS = 20;
/** A perf result older than this is stale: measured again on the next ask. */
export const FRESH_MS = 3 * 86400_000;
/** The perf pattern when none is given: lines `BASELINE <metric> <number> [unit]`. */
export const DEFAULT_PATTERN = '^BASELINE\\s+(\\S+)\\s+(-?[0-9.]+(?:[eE][-+]?[0-9]+)?)\\s*(\\S*)';
/** What a render brings back when no paths are given. */
export const DEFAULT_FILES = ['out'];
/** A run still preparing (making its workspace) after this long was cut short. */
const PREPARE_MS = 30 * 60_000;

export type Recipe = { name: string; kind: Kind; command: string; host: string; folder: string; runs: number; pattern: string; files: string[]; settings: string };
export type Metric = { name: string; median: number; min: number; max: number; n: number; unit: string };
export type Result = { metrics?: Metric[]; images?: string[]; dir: string; logs: string[] };

const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const PLAIN_PATH = /^[A-Za-z0-9._/-]+$/;
const squash = (s: string) => String(s ?? '').replace(/\s+/g, ' ').trim();

const asRecipe = (r: Row): Recipe => ({ name: r.name, kind: r.kind, command: r.command, host: r.host, folder: r.folder, runs: Number(r.runs), pattern: r.pattern, files: JSON.parse(r.files || '[]'), settings: r.settings });

export const recipes = (projectId: string): Recipe[] => all('SELECT * FROM baseline_recipes WHERE project_id = ? ORDER BY name', projectId).map(asRecipe);
export function recipe(projectId: string, name: string): Recipe | null {
  const r = get('SELECT * FROM baseline_recipes WHERE project_id = ? AND name = ?', projectId, String(name ?? '').trim().toLowerCase());
  return r ? asRecipe(r) : null;
}

/** Everything that changes what a recipe measures (its name does not). */
export function recipeHash(r: Recipe): string {
  const { kind, command, folder, runs, pattern, files, settings } = r;
  return createHash('sha1').update(JSON.stringify({ kind, command: squash(command), folder, runs, pattern, files, settings: squash(settings) })).digest('hex').slice(0, 12);
}

export type RecipeInput = { name: string; kind: string; command: string; host?: string; folder?: string; runs?: number; pattern?: string; files?: string[]; settings?: string };

/**
 * Declare or replace a recipe (the director's set_baseline, or the user in Setup). Refused: past the cap, a near
 * duplicate of another recipe (the same command, or the same kind on the same host: merge them), a bad pattern or path.
 * `hostOk` says whether a host name is one of the project's ('' = this machine).
 */
export function saveRecipe(projectId: string, input: RecipeInput, by: string, hostOk: (name: string) => boolean): { recipe: Recipe } | { error: string } {
  const name = String(input.name ?? '').trim().toLowerCase();
  if (!NAME.test(name)) return { error: 'A baseline name is lower-case letters, digits and dashes, up to 40 (e.g. "perf-main" or "render-scenes").' };
  if (!(KINDS as readonly string[]).includes(input.kind)) return { error: 'kind is perf (numbers) or render (images).' };
  const kind = input.kind as Kind;
  const command = String(input.command ?? '').trim();
  if (!command || command.length > 2000) return { error: 'Give the command (up to 2000 characters), run in the workspace\'s src/ at the commit.' };
  const host = String(input.host ?? '').trim();
  if (host && !hostOk(host)) return { error: `"${host}" is not one of this project's hosts (list_hosts).` };
  const folder = String(input.folder ?? '').trim().replace(/^\.\/|\/$/g, '');
  if (folder && (!PLAIN_PATH.test(folder) || folder.startsWith('/') || folder.split('/').includes('..'))) return { error: 'folder is a plain path inside the repository (e.g. "bench").' };
  const runs = Math.round(input.runs ?? (kind === 'perf' ? 5 : 1));
  if (!(runs >= 1 && runs <= MAX_RUNS)) return { error: `runs is 1 to ${MAX_RUNS}.` };
  const pattern = kind === 'perf' ? String(input.pattern ?? '').trim() || DEFAULT_PATTERN : '';
  if (pattern) {
    let re: RegExp;
    try {
      re = new RegExp(pattern, 'm');
    } catch {
      return { error: 'pattern is not a valid regular expression.' };
    }
    const groups = new RegExp(`${re.source}|`).exec('')!.length - 1;
    if (groups < 1) return { error: 'pattern needs a group for the value: (value), or (metric)(value), or (metric)(value)(unit).' };
  }
  const files = kind === 'render' ? (input.files?.length ? input.files.map((f) => f.trim().replace(/\/$/, '')).filter(Boolean) : DEFAULT_FILES) : [];
  for (const f of files) if (!PLAIN_PATH.test(f) || f.startsWith('/') || f.startsWith('-') || f.split('/').includes('..') || !/^(out|src)(\/|$)/.test(f)) return { error: `files: "${f}" must be a plain path under out/ or src/ of the workspace.` };
  const settings = squash(input.settings ?? '').slice(0, 300);
  const others = recipes(projectId).filter((r) => r.name !== name);
  if (others.length >= MAX_RECIPES) return { error: `A project keeps at most ${MAX_RECIPES} baselines (${others.map((r) => r.name).join(', ')}). Merge into one of them or remove one first.` };
  const same = others.find((r) => squash(r.command) === squash(command)) ?? others.find((r) => r.kind === kind && r.host.toLowerCase() === host.toLowerCase());
  if (same) return { error: `Too close to the baseline "${same.name}" (${squash(same.command) === squash(command) ? 'the same command' : `also ${kind} on ${host || 'this machine'}`}). Merge into it: set_baseline name "${same.name}" with one command that measures both.` };
  run(
    'INSERT OR REPLACE INTO baseline_recipes (project_id, name, kind, command, host, folder, runs, pattern, files, settings, updated_by, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    projectId, name, kind, command, host, folder, runs, pattern, JSON.stringify(files), settings, by, now(),
  );
  touchProject(projectId);
  return { recipe: recipe(projectId, name)! };
}

/** Remove a recipe; its stored results stay listed nowhere and are dropped with it. */
export function removeRecipe(projectId: string, name: string): boolean {
  const n = run('DELETE FROM baseline_recipes WHERE project_id = ? AND name = ?', projectId, name).changes;
  if (n) {
    run('DELETE FROM baseline_asks WHERE run_id IN (SELECT id FROM baseline_runs WHERE project_id = ? AND name = ?)', projectId, name);
    run('DELETE FROM baseline_runs WHERE project_id = ? AND name = ?', projectId, name);
    touchProject(projectId);
  }
  return n > 0;
}

// ---------- conditions ----------

/** The host a recipe runs on: the one it names, else this machine. */
export function recipeHost(projectId: string, r: Recipe): Row | undefined {
  const hosts = all('SELECT * FROM hosts WHERE is_local = 1 OR id IN (SELECT host_id FROM project_hosts WHERE project_id = ?)', projectId);
  return r.host ? hosts.find((h) => h.name.toLowerCase() === r.host.toLowerCase() || h.id === r.host) : hosts.find((h) => h.is_local);
}

/** The host's GPU and driver now (its last stats); null when it has none on record (offline, never checked). */
export function gpuOf(host: Row): { gpu: string; driver: string } | null {
  try {
    const info = JSON.parse(host.stats || 'null')?.gpu_info;
    return info ? { gpu: String(info.name ?? ''), driver: String(info.driver ?? '') } : null;
  } catch {
    return null;
  }
}

export type Conditions = { commit: string; host_id: string; gpu: string; driver: string; recipe_hash: string; settings: string };

export function conditionsFor(projectId: string, r: Recipe, commit: string): Conditions | { error: string } {
  const host = recipeHost(projectId, r);
  if (!host) return { error: `The baseline "${r.name}" runs on "${r.host}", which is not one of this project's hosts any more: fix it with set_baseline.` };
  const g = gpuOf(host);
  return { commit, host_id: host.id, gpu: g?.gpu ?? '', driver: g?.driver ?? '', recipe_hash: recipeHash(r), settings: squash(r.settings) };
}

/**
 * Why a stored run does not hold under the conditions now ('' when it does): another driver or GPU (when the host's are
 * known), another recipe, or a perf result older than FRESH_MS.
 */
export function staleWhy(row: Row, c: Conditions, kind: Kind, host: Row | undefined, at = now()): string {
  if (row.recipe_hash !== c.recipe_hash) return 'the recipe changed';
  const g = host ? gpuOf(host) : null;
  if (g && (g.driver !== row.driver || g.gpu !== row.gpu)) return row.gpu === g.gpu ? `the driver changed (${row.driver || 'none'} → ${g.driver || 'none'})` : 'the GPU changed';
  if (kind === 'perf' && at - Number(row.finished_at ?? row.started_at) > FRESH_MS) return 'it is over 3 days old';
  return '';
}

/** The fresh stored result for a key, if any. */
export function freshRun(projectId: string, r: Recipe, c: Conditions): Row | undefined {
  const host = get('SELECT * FROM hosts WHERE id = ?', c.host_id);
  return all("SELECT * FROM baseline_runs WHERE project_id = ? AND name = ? AND commit_sha = ? AND host_id = ? AND status = 'done' ORDER BY finished_at DESC", projectId, r.name, c.commit, c.host_id).find(
    (row) => !staleWhy(row, c, r.kind, host),
  );
}

/** Whether an unfinished run is still under way; one cut short (its job gone) is marked failed. */
export function alive(row: Row): boolean {
  if (row.status === 'done' || row.status === 'failed') return false;
  let ok = true;
  if (row.status === 'preparing') ok = now() - Number(row.started_at) < PREPARE_MS;
  else if (row.status === 'queued') ok = !!get("SELECT 1 FROM parked_commands WHERE id = ? AND state IN ('parked', 'started')", row.job_id ?? '') || !!get('SELECT 1 FROM running_commands WHERE id = ? AND ended_at IS NULL', row.job_id ?? '');
  else if (row.status === 'running') ok = !!get('SELECT 1 FROM running_commands WHERE id = ? AND ended_at IS NULL', row.job_id ?? '');
  if (!ok) run("UPDATE baseline_runs SET status = 'failed', error = 'cut short: its job was stopped or dropped', finished_at = ? WHERE id = ?", now(), row.id);
  return ok;
}

/** The run under way for a key, if any. */
export function pendingRun(projectId: string, r: Recipe, c: Conditions): Row | undefined {
  return all("SELECT * FROM baseline_runs WHERE project_id = ? AND name = ? AND commit_sha = ? AND host_id = ? AND recipe_hash = ? AND status IN ('preparing', 'queued', 'running') ORDER BY started_at", projectId, r.name, c.commit, c.host_id, c.recipe_hash).find(alive);
}

/** An agent asked for a run's result (it is told when the run ends, unless `told`). */
export function addAsk(runId: string, agentId: string, taskId: string | null, told = false) {
  run('INSERT INTO baseline_asks (run_id, agent_id, task_id, at, told) VALUES (?,?,?,?,?) ON CONFLICT(run_id, agent_id) DO UPDATE SET told = MIN(told, excluded.told), at = excluded.at', runId, agentId, taskId, now(), told ? 1 : 0);
}

// ---------- text and views ----------

const fmt = (n: number) => String(Number(n.toPrecision(4)));
/** Spread as a share of the median: (max − min) / median. */
export const spreadPct = (m: Metric) => (m.median ? ((m.max - m.min) / Math.abs(m.median)) * 100 : 0);

/** A done run's result as text for an agent. */
export function resultText(row: Row): string {
  const res: Result = JSON.parse(row.result || '{}');
  const head = `Baseline "${row.name}" at ${String(row.commit_sha).slice(0, 7)} (${row.gpu ? `${row.gpu}${row.driver ? `, driver ${row.driver}` : ''}` : 'no GPU on record'}${row.settings ? `, ${row.settings}` : ''}; measured ${new Date(Number(row.finished_at)).toISOString().slice(0, 16).replace('T', ' ')} UTC)`;
  const lines = [head];
  if (res.metrics) {
    if (!res.metrics.length) lines.push('No numbers matched its pattern; see the logs.');
    for (const m of res.metrics) lines.push(`- ${m.name}: median ${fmt(m.median)}${m.unit ? ` ${m.unit}` : ''}, min ${fmt(m.min)}, max ${fmt(m.max)}, spread ${spreadPct(m).toFixed(1)}% over ${m.n} run${m.n === 1 ? '' : 's'}`);
  }
  if (res.images) lines.push(res.images.length ? `Images (${res.images.length}):\n${res.images.slice(0, 20).map((p) => `- ${p}`).join('\n')}` : 'No images came back; see the logs.');
  if (res.logs?.length) lines.push(`Logs: ${res.dir}/out/baseline/`);
  const previews: string[] = JSON.parse(row.previews || '[]');
  if (previews.length) lines.push(`Previews: ${previews.map((p) => `[[${p}]]`).join(', ')}`);
  return lines.join('\n');
}

/** Setup's Baselines section: each recipe with its latest runs (newest commit first) and whether each still holds. */
export function baselinesView(projectId: string): Row[] {
  return recipes(projectId).map((r) => {
    const host = recipeHost(projectId, r);
    const hash = recipeHash(r);
    const rows = all('SELECT * FROM baseline_runs WHERE project_id = ? AND name = ? ORDER BY started_at DESC LIMIT 30', projectId, r.name);
    const seen = new Set<string>();
    const latest = rows.filter((row) => !seen.has(row.commit_sha) && seen.add(row.commit_sha)).slice(0, 6);
    return {
      ...r,
      host_name: host?.name ?? (r.host || 'this machine'),
      runs_list: latest.map((row) => {
        const c: Conditions = { commit: row.commit_sha, host_id: row.host_id, gpu: row.gpu, driver: row.driver, recipe_hash: hash, settings: squash(r.settings) };
        const res: Result | null = row.result ? JSON.parse(row.result) : null;
        return {
          id: row.id, commit: row.commit_sha, status: row.status, error: row.error, gpu: row.gpu, driver: row.driver, started_at: row.started_at, finished_at: row.finished_at,
          stale: row.status === 'done' ? staleWhy(row, c, r.kind, host) || null : null,
          metrics: res?.metrics ?? null, images: res?.images?.length ?? null, previews: JSON.parse(row.previews || '[]'),
          tasks: all('SELECT DISTINCT task_id FROM baseline_asks WHERE run_id = ? AND task_id IS NOT NULL', row.id).map((a) => a.task_id),
        };
      }),
    };
  });
}

/** The baselines a task asked for (what it compared against). */
export function taskBaselines(taskId: string): Row[] {
  return all('SELECT r.id, r.name, r.commit_sha AS commit, r.status, r.previews, r.finished_at FROM baseline_asks a JOIN baseline_runs r ON r.id = a.run_id WHERE a.task_id = ? ORDER BY a.at', taskId).map((r) => ({ ...r, previews: JSON.parse(r.previews || '[]') }));
}

/** The baselines part of an agent's system prompt: '' when the project declares none (builders), one line (director). */
export function baselinesPrompt(projectId: string, manager: boolean): string {
  if (manager) return `# Baselines\nExpensive runs agents repeat on main (perf runs, render tests) become baselines, measured once per commit and reused by every task: see set_baseline. When a second task needs main's numbers or renders for comparison, create a baseline for them (set_baseline) before scheduling it, and name the baseline in the brief.`;
  const names = recipes(projectId).map((r) => r.name);
  if (!names.length) return '';
  return `# Baselines\nThis project's baselines (${names.join(', ')}) are measured once per commit and stored: for main's numbers or renders call get_baseline (name; commit defaults to your task's base), which returns a stored result at once or measures it once and sends it to you. Never rebuild or re-measure main for a baseline; measure only your own change.`;
}
