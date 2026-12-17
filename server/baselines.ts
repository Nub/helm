import { execFile, execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, join, relative } from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { all, get, newId, now, run } from './db.ts';
import type { Row } from './db.ts';
import { addPreview, getAgent, getProject, touchProject } from './store.ts';
import { claimHost, HEAVY, hostResources } from './hosts.ts';
import { createWorkspace, endWorkspace, platformOf, transport } from './hostwork.ts';
import { noteAgent, onJobGate, onOwnJobCheck, onOwnJobEnded, runJob } from './hostjobs.ts';
import type { JobEnd } from './hostsupervise.ts';
import { addTaskMessage, getTask } from './tasks.ts';
import { addAsk, conditionsFor, freshRun, pendingRun, recipe, recipes, resultText } from './baselinestore.ts';
import type { Conditions, Metric, Recipe, Result } from './baselinestore.ts';

/**
 * Baselines, the runner's side (the store is baselinestore.ts): get_baseline returns a stored result at once, joins the
 * run under way for the same key, or starts one; jobGate refuses an agent's own run of a stored baseline.
 *
 * A run: a fresh host workspace at the commit (hostwork.ts), the recipe's command run `runs` times there through the
 * workspace's clean runner, as one job Helm supervises (hostjobs.ts runJob): under an exclusive lease for perf (the
 * host's GPU, else its heavy-job slot; queued like any job), without one for render. When it ends the logs and images come back, perf
 * numbers become median, min and max per metric, previews are posted (a chart; images, or compares against the last
 * render), and every asker is told, which wakes it.
 */

const exec = promisify(execFile);
async function git(cwd: string, args: string[]): Promise<string | null> {
  try {
    return (await exec('git', ['-C', cwd, ...args], { timeout: 15_000 })).stdout.trim();
  } catch {
    return null;
  }
}

/** The commit a task's baseline is of by default: where its worktree branched from main, else main's HEAD. */
async function baseCommit(agent: Row, project: Row): Promise<string | null> {
  const main = await git(project.path, ['rev-parse', 'HEAD']);
  const wt = get("SELECT path FROM artifacts WHERE agent_id = ? AND kind = 'worktree' AND removed_at IS NULL ORDER BY created_at DESC LIMIT 1", agent.id);
  if (wt?.path && main && existsSync(wt.path)) {
    const base = await git(wt.path, ['merge-base', 'HEAD', main]);
    if (base && /^[0-9a-f]{40}$/.test(base)) return base;
  }
  return main;
}

const IMAGE = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
function walk(dir: string, out: string[] = []): string[] {
  let names: string[] = [];
  try {
    names = readdirSync(dir).sort();
  } catch {}
  for (const n of names) {
    const p = join(dir, n);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (st.isFile()) out.push(p);
  }
  return out;
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** Perf: every match of the pattern in each run's log, per metric (one group: the value, named for the recipe). */
export function parseMetrics(r: Recipe, logs: string[]): Metric[] {
  const values = new Map<string, { xs: number[]; unit: string }>();
  for (const log of logs) {
    for (const m of log.matchAll(new RegExp(r.pattern, 'gm'))) {
      const [name, raw, unit] = m.length > 2 ? [m[1], m[2], m[3] ?? ''] : [r.name, m[1], ''];
      const x = Number(raw);
      if (!name || !Number.isFinite(x)) continue;
      const v = values.get(name) ?? values.set(name, { xs: [], unit: unit || '' }).get(name)!;
      v.xs.push(x);
    }
  }
  return [...values.entries()].map(([name, v]) => ({ name, median: median(v.xs), min: Math.min(...v.xs), max: Math.max(...v.xs), n: v.xs.length, unit: v.unit }));
}

/** The script a run executes in its workspace: the command `runs` times through the clean runner, a log per run. */
export function runScript(ws: string, runs: number): string {
  return [
    '#!/usr/bin/env bash',
    `W="${ws}"`,
    'mkdir -p "$W/out/baseline"',
    'i=1',
    `while [ $i -le ${runs} ]; do`,
    `  echo "HELM-PROGRESS $((i - 1))/${runs} run $i"`,
    '  "$W/.helm/run" < "$W/.helm/baseline.cmd" > "$W/out/baseline/run-$i.log" 2>&1',
    '  c=$?',
    '  tail -3 "$W/out/baseline/run-$i.log"',
    '  if [ $c -ne 0 ]; then echo "run $i exited with $c"; exit $c; fi',
    '  i=$((i + 1))',
    'done',
    `echo "HELM-PROGRESS ${runs}/${runs} done"`,
    '',
  ].join('\n');
}

const failRun = (id: string, error: string) => {
  run("UPDATE baseline_runs SET status = 'failed', error = ?, finished_at = ? WHERE id = ?", error.slice(0, 2000), now(), id);
  tellAskers(id);
};

/** A new run of a key: its row first (so a second ask joins it), then the workspace and the job, in the background. */
function startRun(project: Row, r: Recipe, c: Conditions, agent: Row): Row {
  const id = newId('bl');
  run(
    "INSERT INTO baseline_runs (id, project_id, name, commit_sha, host_id, gpu, driver, recipe_hash, settings, status, started_at) VALUES (?,?,?,?,?,?,?,?,?,'preparing',?)",
    id, project.id, r.name, c.commit, c.host_id, c.gpu, c.driver, c.recipe_hash, c.settings, now(),
  );
  addAsk(id, agent.id, agent.task_id ?? null);
  touchProject(project.id);
  void prepare(id, project, r, c, agent).catch((err) => failRun(id, `Helm could not start it: ${String(err).slice(0, 300)}`));
  return get('SELECT * FROM baseline_runs WHERE id = ?', id)!;
}

/** How Helm prepares and starts a run (tests replace it). */
export let prepare = async (id: string, project: Row, r: Recipe, c: Conditions, agent: Row): Promise<void> => {
  const host = get('SELECT * FROM hosts WHERE id = ?', c.host_id)!;
  if (platformOf(host) === 'windows') return failRun(id, `Baselines run on Linux and macOS hosts; ${host.name} is Windows.`);
  const made = await createWorkspace({ host, project, taskId: agent.task_id ?? null, agentId: agent.id, job: `baseline-${r.name}`, commit: c.commit, fresh: true });
  if ('error' in made) return failRun(id, made.error);
  const w = made.workspace;
  const ws = String(w.note);
  const cmd = r.folder ? `cd '${r.folder}' || exit 1\n${r.command}\n` : `${r.command}\n`;
  for (const [file, body] of [['baseline.cmd', cmd], ['baseline.sh', runScript(ws, r.runs)]]) {
    const put = await transport(host, `cat > "${ws}/.helm/${file}"`, Readable.from([body]));
    if (put.code !== 0) {
      await endWorkspace(w.id, true);
      return failRun(id, `Could not write the run script on ${host.name}: ${(put.err || put.out).trim().slice(0, 300)}`);
    }
  }
  const jobId = newId('job');
  const command = host.is_local ? `bash ${ws}/.helm/baseline.sh` : `ssh ${host.port ? `-p ${host.port} ` : ''}${host.ssh_target} bash ${ws}/.helm/baseline.sh`;
  const last = get("SELECT finished_at - started_at AS ms FROM baseline_runs WHERE project_id = ? AND name = ? AND status = 'done' ORDER BY finished_at DESC LIMIT 1", project.id, r.name);
  const job = { id: jobId, project_id: project.id, agent_id: agent.id, task_id: agent.task_id ?? null, command, label: `Baseline ${r.name} at ${c.commit.slice(0, 7)}`, cwd: project.path, host_id: host.id, claim_id: null as string | null, estimate_ms: last?.ms ? Number(last.ms) : null };
  run('UPDATE baseline_runs SET workspace_id = ?, job_id = ? WHERE id = ?', w.id, jobId, id);
  if (r.kind === 'perf') {
    // Perf: exclusive, the host's GPU where it has one, else its heavy-job slot; queued like any job (Helm starts the
    // parked job on the grant).
    const resource = hostResources(host.id).some((x) => x.name === 'gpu') ? 'gpu' : HEAVY;
    const res = claimHost(agent.id, host.id, job.label, false, { resource, auto: true });
    if ('error' in res) {
      await endWorkspace(w.id, true);
      return failRun(id, res.error);
    }
    if (res.queued) {
      run(
        'INSERT INTO parked_commands (id, project_id, agent_id, task_id, command, label, cwd, host_id, resource, estimate_ms, parked_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        jobId, project.id, agent.id, job.task_id, command, job.label, project.path, host.id, resource, job.estimate_ms, now(),
      );
      run("UPDATE baseline_runs SET status = 'queued' WHERE id = ?", id);
      touchProject(project.id);
      return;
    }
    job.claim_id = get('SELECT id FROM host_claims WHERE agent_id = ? AND host_id = ? AND resource = ?', agent.id, host.id, resource)?.id ?? null;
  }
  run("UPDATE baseline_runs SET status = 'running' WHERE id = ?", id);
  runJob(job);
};
export const setPrepare = (fn: typeof prepare) => {
  prepare = fn;
};

/** A job ended: the run's (if it is one) is finished here. */
export function jobEnded(jobId: string, end: JobEnd): boolean {
  const row = get("SELECT * FROM baseline_runs WHERE job_id = ? AND status IN ('queued', 'running')", jobId);
  if (!row) return false;
  void finish(row, end).catch((err) => failRun(row.id, `Helm could not read its results: ${String(err).slice(0, 300)}`));
  return true;
}
onOwnJobEnded(jobEnded);
// A run's job is Helm's own: it outlives the asker it is filed under stopping or erroring (hosts.ts releaseAgentClaims).
onOwnJobCheck((jobId) => !!get("SELECT 1 FROM baseline_runs WHERE job_id = ? AND status IN ('queued', 'running')", jobId));

/** Bring the results back, read them, post the previews and tell the askers. `dir` is given by tests. */
export async function finish(row: Row, end: JobEnd, dir?: string): Promise<void> {
  const r = recipe(row.project_id, row.name);
  if (!r) return failRun(row.id, 'Its recipe was removed while it ran.');
  const ok = end.reason === 'exit' && end.code === 0;
  let results = dir ?? null;
  if (!dir && row.workspace_id) {
    const outs = r.kind === 'render' && !r.files.includes('out') ? ['out/baseline', ...r.files] : ['out'];
    const back = await endWorkspace(row.workspace_id, ok, outs);
    if ('error' in back) return failRun(row.id, back.error);
    results = back.results;
  }
  const logs: string[] = [];
  for (let i = 1; i <= r.runs; i++) {
    try {
      logs.push(readFileSync(join(results ?? '', 'out', 'baseline', `run-${i}.log`), 'utf8'));
    } catch {}
  }
  if (!ok) {
    const why = end.reason === 'exit' ? `exit code ${end.code ?? 'none'}` : `Helm stopped it (${end.reason})`;
    return failRun(row.id, `${why}. Last lines:\n${(logs.at(-1) ?? '').split('\n').slice(-15).join('\n')}`);
  }
  const res: Result = { dir: results ?? '', logs: logs.map((_, i) => `run-${i + 1}.log`) };
  if (r.kind === 'perf') {
    res.metrics = parseMetrics(r, logs);
    if (!res.metrics.length) return failRun(row.id, `No line matched its pattern (${r.pattern}). Print lines like "BASELINE fps 143.2 fps", or fix the pattern with set_baseline.`);
  } else {
    res.images = walk(results ?? '').filter((p) => IMAGE.has(extname(p).toLowerCase()) && !relative(results ?? '', p).startsWith('out/baseline/'));
  }
  run("UPDATE baseline_runs SET status = 'done', result = ?, finished_at = ? WHERE id = ?", JSON.stringify(res), now(), row.id);
  const done = get('SELECT * FROM baseline_runs WHERE id = ?', row.id)!;
  run('UPDATE baseline_runs SET previews = ? WHERE id = ?', JSON.stringify(postPreviews(done, r, res)), row.id);
  tellAskers(row.id);
}

/** Perf: one chart of the medians. Render: up to four images, each a compare against the last render of another commit. */
function postPreviews(row: Row, r: Recipe, res: Result): string[] {
  const project = getProject(row.project_id);
  const ask = get('SELECT agent_id, task_id FROM baseline_asks WHERE run_id = ? ORDER BY at LIMIT 1', row.id);
  if (!project) return [];
  const sha = String(row.commit_sha).slice(0, 7);
  const ids: string[] = [];
  const post = (input: Parameters<typeof addPreview>[2]) => {
    const p = addPreview(project, ask?.agent_id ?? null, { ...input, task_id: ask?.task_id ?? null, recipe: { command: r.command, commit: row.commit_sha, notes: `Baseline "${r.name}" (${r.runs} run${r.runs === 1 ? '' : 's'})` } });
    if (!('error' in p)) ids.push(p.id);
  };
  if (res.metrics?.length) {
    post({
      kind: 'chart',
      title: `Baseline ${r.name} at ${sha}`,
      key: `baseline-${r.name}`,
      caption: res.metrics.map((m) => `${m.name} ${m.median}${m.unit ? ` ${m.unit}` : ''} (${m.min}–${m.max})`).join('; ').slice(0, 600),
      content: JSON.stringify({ type: 'bar', labels: res.metrics.map((m) => m.name), series: [{ name: 'median', values: res.metrics.map((m) => m.median) }, { name: 'min', values: res.metrics.map((m) => m.min) }, { name: 'max', values: res.metrics.map((m) => m.max) }] }),
    });
  }
  if (res.images?.length) {
    const prev = get("SELECT * FROM baseline_runs WHERE project_id = ? AND name = ? AND status = 'done' AND commit_sha != ? AND id != ? ORDER BY finished_at DESC LIMIT 1", row.project_id, r.name, row.commit_sha, row.id);
    const before: string[] = prev?.result ? (JSON.parse(prev.result).images ?? []) : [];
    for (const img of res.images.slice(0, 4)) {
      const rel = relative(res.dir, img);
      const old = before.find((b) => relative(JSON.parse(prev!.result).dir, b) === rel && existsSync(b));
      const name = basename(img);
      if (old) post({ kind: 'compare', title: `Baseline ${r.name}: ${name}`, key: `baseline-${r.name}-${name}`.slice(0, 60), before: { path: old, label: String(prev!.commit_sha).slice(0, 7) }, after: { path: img, label: sha } });
      else post({ kind: 'image', title: `Baseline ${r.name}: ${name}`, key: `baseline-${r.name}-${name}`.slice(0, 60), path: img, caption: `At ${sha}` });
    }
  }
  return ids;
}

/** Every asker not yet told hears the result (which wakes it); its task's thread records what it compared against. */
function tellAskers(runId: string) {
  const row = get('SELECT * FROM baseline_runs WHERE id = ?', runId);
  if (!row) return;
  const text = row.status === 'done' ? resultText(row) : `Baseline "${row.name}" at ${String(row.commit_sha).slice(0, 7)} failed: ${row.error}\nFix the cause (or the recipe, with your manager), then get_baseline again.`;
  for (const a of all('SELECT * FROM baseline_asks WHERE run_id = ? AND told = 0', runId)) {
    run('UPDATE baseline_asks SET told = 1 WHERE run_id = ? AND agent_id = ?', runId, a.agent_id);
    noteAgent(a.agent_id, `<helm-note kind="baseline">${text}</helm-note>`);
    if (row.status === 'done') recordOnTask(a.task_id, row);
  }
  touchProject(row.project_id);
}

function recordOnTask(taskId: string | null, row: Row) {
  const task = taskId ? getTask(taskId) : null;
  if (!task) return;
  const res: Result = JSON.parse(row.result || '{}');
  const what = res.metrics ? res.metrics.slice(0, 4).map((m) => `${m.name} ${m.median}${m.unit ? ` ${m.unit}` : ''}`).join(', ') : `${res.images?.length ?? 0} image(s)`;
  const previews: string[] = JSON.parse(row.previews || '[]');
  addTaskMessage(task, { author: 'system', name: 'Helm' }, `Compared against baseline "${row.name}" at ${String(row.commit_sha).slice(0, 7)}: ${what}.${previews.length ? ` ${previews.map((p) => `[[${p}]]`).join(' ')}` : ''}`);
}

/** get_baseline: the stored result now, or a run started or joined (the agent is told when it ends). */
export async function getBaseline(agentId: string, name: string, commitRef?: string): Promise<{ text: string; error?: boolean }> {
  const agent = getAgent(agentId);
  const project = agent ? getProject(agent.project_id) : undefined;
  if (!agent || !project) return { text: 'No such agent.', error: true };
  const r = recipe(project.id, name);
  if (!r) {
    const names = recipes(project.id).map((x) => x.name);
    return { text: names.length ? `No baseline "${name}". This project's: ${names.join(', ')}.` : 'This project declares no baselines (the director declares them with set_baseline).', error: true };
  }
  const ref = commitRef?.trim();
  if (ref && !/^[A-Za-z0-9._/~^-]{1,80}$/.test(ref)) return { text: 'Give a commit, branch or tag name.', error: true };
  const commit = ref ? await git(project.path, ['rev-parse', '--verify', `${ref}^{commit}`]) : await baseCommit(agent, project);
  if (!commit || !/^[0-9a-f]{40}$/.test(commit)) return { text: ref ? `No commit "${ref}" in the project's repository.` : 'The project folder has no commit to measure.', error: true };
  const c = conditionsFor(project.id, r, commit);
  if ('error' in c) return { text: c.error, error: true };
  const stored = freshRun(project.id, r, c);
  if (stored) {
    // The task's thread records it once per run (an asker told of the run already has the line).
    const seen = agent.task_id && get('SELECT 1 FROM baseline_asks WHERE run_id = ? AND task_id = ?', stored.id, agent.task_id);
    addAsk(stored.id, agent.id, agent.task_id ?? null, true);
    if (!seen) recordOnTask(agent.task_id ?? null, stored);
    return { text: `${resultText(stored)}\nStored: nothing was run.` };
  }
  const pending = pendingRun(project.id, r, c);
  if (pending) {
    addAsk(pending.id, agent.id, agent.task_id ?? null);
    return { text: `Baseline "${r.name}" at ${commit.slice(0, 7)} is already being measured (since ${new Date(Number(pending.started_at)).toISOString().slice(11, 16)} UTC): you joined that run. Helm sends you the result when it ends; carry on meanwhile, and do not run it yourself.` };
  }
  startRun(project, r, c, agent);
  return { text: `Baseline "${r.name}" at ${commit.slice(0, 7)} is not stored for these conditions, so Helm measures it once now (${r.runs} run${r.runs === 1 ? '' : 's'} in a clean workspace on ${get('SELECT name FROM hosts WHERE id = ?', c.host_id)?.name}${r.kind === 'perf' ? ', under an exclusive lease' : ''}). It sends you the result when it ends; carry on meanwhile, and do not run it yourself.` };
}

const squash = (s: string) => String(s ?? '').replace(/\s+/g, ' ').trim();
const gitSync = (cwd: string, args: string[]) => {
  try {
    return execFileSync('git', ['-C', cwd, ...args], { timeout: 3000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
};

/**
 * jobGate: a command that runs a declared baseline's command, in a clean checkout of a commit whose result is stored
 * and fresh, is refused and pointed at get_baseline. A changed work tree (uncommitted edits) is the agent's own
 * measurement and runs.
 */
export function baselineGate(agent: Row, command: string, cwd?: string): string | null {
  const c = squash(command);
  const hits = recipes(agent.project_id).filter((r) => squash(r.command).length >= 6 && c.includes(squash(r.command)));
  if (!hits.length) return null;
  const dir = cwd || getProject(agent.project_id)?.path;
  if (!dir) return null;
  const head = gitSync(dir, ['rev-parse', 'HEAD']);
  if (!head || gitSync(dir, ['status', '--porcelain', '--untracked-files=no'])) return null;
  for (const r of hits) {
    const cond = conditionsFor(agent.project_id, r, head);
    if ('error' in cond) continue;
    const stored = freshRun(agent.project_id, r, cond);
    if (stored) return `Refused: this measures the baseline "${r.name}" at ${head.slice(0, 7)}, which Helm already has stored (measured ${new Date(Number(stored.finished_at)).toISOString().slice(0, 16).replace('T', ' ')} UTC). Call get_baseline with name "${r.name}" for it instead: it returns at once. Never rebuild or re-measure main for a baseline; measure only your own change.`;
  }
  return null;
}
onJobGate(baselineGate);
