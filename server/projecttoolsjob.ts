import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';
import { Readable } from 'node:stream';
import { all, get, newId, now, run } from './db.ts';
import type { Row } from './db.ts';
import { rootAgent } from './agents.ts';
import { addPreview, getProject, touchProject } from './store.ts';
import { claimHost, findProjectHost, HEAVY, leaveOwnQueue, localHost, releaseAgentClaims } from './hosts.ts';
import { createWorkspace, endWorkspace, platformOf, quote, transport } from './hostwork.ts';
import { onOwnJobCheck, onOwnJobEnded, onOwnJobLost, runJob } from './hostjobs.ts';
import { cancelSupervised } from './hostsupervise.ts';
import type { JobEnd } from './hostsupervise.ts';
import { commandEnded, jobSpec, needsClaim } from './commands.ts';
import { wantsGpu } from './hostenforce.ts';
import { addTaskMessage, getTask } from './tasks.ts';
import { getProjectTool, outputList } from './projecttools.ts';
import type { ProjectTool } from './projecttools.ts';
import { onToolRunOps } from './projecttoolsrun.ts';

/**
 * A command tool's run, done by Helm with no agent (runner side; the run's row is projecttools.ts recordCommandRun).
 *
 * A fresh workspace at the main checkout's HEAD on the tool's host (hostwork.ts), the command run there through the
 * workspace's clean runner in the tool's folder, as one supervised job (hostjobs.ts runJob), queued for the GPU or the
 * heavy-job slot like any job. The topic never enters a shell string: it is written to a file in the workspace, read
 * into HELM_TOPIC, and `{topic}` in the command stands for "$HELM_TOPIC". When the job ends the tool's output files come
 * back and are posted as previews by their kind (a .json with a "series" array as a chart), else the last lines as
 * text; a failure posts its error with the last lines. The previews go on the task the run was inside, if any.
 *
 * The job runs under the project director's id (running_commands and claims need an agent), but its end is Helm's own
 * (onOwnJobEnded): no agent is told, so no model turn is spent.
 */

const OUT = 'out/tool';
const LAST_LINES = 40;

/** The script the workspace's runner evaluates: topic from its file, the folder, the command, the outputs copied out. */
export function toolScript(t: Pick<ProjectTool, 'command' | 'folder' | 'outputs'>): string {
  const outs = outputList(t.outputs);
  return [
    'export HELM_TOPIC="$(cat "$HELM_WORKSPACE/.helm/topic")"',
    `export HELM_OUT="$HELM_WORKSPACE/${OUT}"`,
    // A build slot keeps the workspace between runs: last run's outputs go first.
    'rm -rf "$HELM_OUT" && mkdir -p "$HELM_OUT"',
    ...(t.folder ? [`cd ${quote(t.folder)} || exit 1`] : []),
    '(',
    t.command.replace(/\{topic\}/g, '"$HELM_TOPIC"'),
    ')',
    'helm_code=$?',
    ...(outs.length ? [`for f in ${outs.map(quote).join(' ')}; do if [ -f "$f" ]; then mkdir -p "$HELM_OUT/$(dirname "$f")" && cp "$f" "$HELM_OUT/$f"; fi; done`] : []),
    'exit $helm_code',
    '',
  ].join('\n');
}

const runRow = (id: number) => get('SELECT * FROM project_tool_runs WHERE id = ?', id);
const setRun = (id: number, fields: Record<string, unknown>) => {
  const keys = Object.keys(fields);
  run(`UPDATE project_tool_runs SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, ...keys.map((k) => fields[k] as any), id);
  const r = runRow(id);
  if (r) touchProject(r.project_id);
};

/** The run failed before or after its job: the error on its row, a text preview, and a line on its task. */
function failRun(id: number, error: string, output = '') {
  const r = runRow(id);
  if (!r) return;
  const t = getProjectTool(r.tool_id);
  setRun(id, { status: 'failed', error: error.slice(0, 2000), finished_at: now() });
  if (t) post(r, t, [{ kind: 'text', title: `${title(t, r)} failed`, content: `${error}${output ? `\n\nLast lines:\n${output}` : ''}` }]);
}

const title = (t: ProjectTool, r: Row) => `${t.name}${r.topic ? `: ${r.topic}` : ''}`.slice(0, 120);

/** Start a run (runner side; projecttoolsrun.ts calls it in this process, runner.ts for the web service's). */
export function startCommandRun(id: number): void {
  const r = runRow(id);
  if (!r || r.status !== 'starting' || preparing.has(id)) return;
  preparing.add(id);
  void prepare(id)
    .catch((err) => failRun(id, `Helm could not start it: ${String(err?.message ?? err).slice(0, 300)}`))
    .finally(() => preparing.delete(id));
}
/** Runs being prepared in this process (the sweep leaves them alone, however long the code takes to reach the host). */
const preparing = new Set<number>();


/** How Helm prepares and starts a run (tests replace it). */
export let prepare = async (id: number): Promise<void> => {
  const r = runRow(id)!;
  const t = getProjectTool(r.tool_id);
  const project = getProject(r.project_id);
  if (!t || !project) return failRun(id, 'The tool or its project was removed.');
  const host = t.host ? findProjectHost(project.id, t.host) : localHost();
  if (!host) return failRun(id, `"${t.host}" is not one of this project's hosts.`);
  if (platformOf(host) === 'windows') return failRun(id, `Command tools run on Linux and macOS hosts; ${host.name} is Windows.`);
  // The host's build slot where it has one (a repeated run builds incrementally), else a fresh folder; a fresh one too
  // when the slot is in use by another job, rather than waiting for it.
  let made = await createWorkspace({ host, project, taskId: r.task_id || null, job: `tool-${t.name}` });
  if ('busy' in made && made.busy) made = await createWorkspace({ host, project, taskId: r.task_id || null, job: `tool-${t.name}`, fresh: true });
  if ('error' in made) return failRun(id, made.error);
  const w = made.workspace;
  const ws = String(w.note);
  setRun(id, { workspace_id: w.id });
  const sh = `#!/usr/bin/env bash\nexec "${ws}/.helm/run" < "${ws}/.helm/tool.cmd" 2>&1\n`;
  for (const [file, body] of [['tool.cmd', toolScript(t)], ['topic', String(r.topic ?? '')], ['tool.sh', sh]]) {
    const put = await transport(host, `cat > "${ws}/.helm/${file}"`, Readable.from([body]));
    if (put.code !== 0) {
      await endWorkspace(w.id, false);
      return failRun(id, `Could not write the run script on ${host.name}: ${(put.err || put.out).trim().slice(0, 300)}`);
    }
  }
  const command = host.is_local ? `bash ${ws}/.helm/tool.sh` : `ssh ${host.port ? `-p ${host.port} ` : ''}${host.ssh_target} bash ${ws}/.helm/tool.sh`;
  launchRun(id, t, project, host, command, project.path);
};
export const setPrepare = (fn: typeof prepare) => {
  prepare = fn;
};

/**
 * The job of a prepared run: under the GPU lease or the heavy-job slot when the command needs one (HELM_RESOURCE named
 * in it, a known GPU launch, or a known long command), parked when that is taken (Helm starts it on the grant).
 */
export function launchRun(id: number, t: ProjectTool, project: Row, host: Row, command: string, cwd: string) {
  const r = runRow(id)!;
  // Cancelled while its workspace was made.
  if (r.status !== 'starting') return void (r.workspace_id && endWorkspace(r.workspace_id, false).catch(() => {}));
  // Under the director's id: running_commands and host claims need an agent; the job's end is Helm's own (no turn).
  const agent = rootAgent(project);
  const jobId = newId('job');
  const last = get("SELECT finished_at - at AS ms FROM project_tool_runs WHERE tool_id = ? AND kind = 'command' AND status = 'done' ORDER BY finished_at DESC LIMIT 1", t.id);
  const job = { id: jobId, project_id: project.id, agent_id: agent.id, task_id: r.task_id || null, command, label: `Tool ${title(t, r)}`.slice(0, 200), cwd, host_id: host.id, claim_id: null as string | null, estimate_ms: last?.ms ? Number(last.ms) : null };
  setRun(id, { job_id: jobId });
  const spec = jobSpec(t.command);
  const resource = spec.none ? null : spec.resource ?? (wantsGpu(t.command, host.id, project.id) ? 'gpu' : needsClaim(project.id, t.command) ? HEAVY : null);
  if (resource) {
    const res = claimHost(agent.id, host.id, job.label, false, { resource, auto: true, own: true });
    if ('error' in res) return void endRun(id, res.error);
    if (res.queued) {
      run(
        'INSERT INTO parked_commands (id, project_id, agent_id, task_id, command, label, cwd, host_id, resource, estimate_ms, parked_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        jobId, project.id, agent.id, job.task_id, command, job.label, cwd, host.id, resource, job.estimate_ms, now(),
      );
      setRun(id, { status: 'queued' });
      return;
    }
    job.claim_id = get('SELECT id FROM host_claims WHERE agent_id = ? AND host_id = ? AND resource = ?', agent.id, host.id, resource)?.id ?? null;
  }
  setRun(id, { status: 'running' });
  runJob(job);
}

/** The run fails (before its job ran, or its job was lost) and its workspace ends. */
async function endRun(id: number, error: string) {
  const r = runRow(id);
  failRun(id, error);
  if (r?.workspace_id) await endWorkspace(r.workspace_id, false).catch(() => {});
}

/** A job ended: the run's (if it is one) is finished here, with no agent told. */
export function toolJobEnded(jobId: string, end: JobEnd): boolean {
  const r = get("SELECT * FROM project_tool_runs WHERE job_id = ? AND kind = 'command' AND status IN ('queued', 'running')", jobId);
  if (!r) return false;
  void finish(r, end).catch((err) => failRun(Number(r.id), `Helm could not read its results: ${String(err?.message ?? err).slice(0, 300)}`));
  return true;
}
onOwnJobEnded(toolJobEnded);

function lastLines(file: string | null | undefined): string {
  if (!file) return '';
  try {
    return readFileSync(file, 'utf8').split('\n').filter((l) => !/^HELM-(PROGRESS|ALIVE)\b/.test(l)).slice(-LAST_LINES).join('\n').slice(-4000).trim();
  } catch {
    return '';
  }
}

/** Where a run's outputs come back to: its workspace's results (the workspace ends). Tests replace it. */
export let fetchResults = async (r: Row, ok: boolean): Promise<string | null> => {
  if (!r.workspace_id) return null;
  const back = await endWorkspace(r.workspace_id, ok, [OUT]);
  return 'error' in back ? null : back.results;
};
export const setFetchResults = (fn: typeof fetchResults) => {
  fetchResults = fn;
};

/** Bring the outputs back and post them. */
export async function finish(r: Row, end: JobEnd): Promise<void> {
  const id = Number(r.id);
  const t = getProjectTool(r.tool_id);
  if (!t) return failRun(id, 'The tool was removed while it ran.');
  const ok = end.reason === 'exit' && end.code === 0;
  const out = end.filtered ?? lastLines(get('SELECT output_file FROM running_commands WHERE id = ?', r.job_id)?.output_file);
  const results = await fetchResults(r, ok);
  if (!ok) {
    const why = end.reason === 'exit' ? (end.code == null ? 'It ended with no exit code (killed, or its host restarted).' : `It exited with code ${end.code}.`)
      : end.reason === 'stall' ? `Helm stopped it after ${end.minutes} min with no output or activity.`
        : end.reason === 'ceiling' ? `Helm stopped it at its ${end.minutes} min ceiling.`
          : end.reason === 'lost' ? `Its host did not answer for ${end.minutes} min.`
            : 'It could not start on its host.';
    return failRun(id, why, out);
  }
  const posts: Post[] = [];
  const outs = outputList(t.outputs);
  for (const o of outs) {
    const f = results ? join(results, OUT, o) : '';
    if (!f || !existsSync(f) || !statSync(f).isFile()) continue;
    const name = (outs.length > 1 ? `${title(t, r)} · ${o}` : title(t, r)).slice(0, 120);
    if (extname(f).toLowerCase() === '.json') {
      const text = readFileSync(f, 'utf8');
      let chart = false;
      try {
        chart = Array.isArray(JSON.parse(text)?.series);
      } catch {}
      posts.push(chart ? { kind: 'chart', title: name, content: text } : { kind: 'text', title: name, content: text.slice(0, 200_000) });
    } else posts.push({ title: name, path: f });
  }
  if (!posts.length) posts.push({ kind: 'text', title: title(t, r), content: out || '(It printed nothing.)' });
  setRun(id, { status: 'done', finished_at: now() });
  post(r, t, posts);
}

type Post = { kind?: string; title: string; content?: string; path?: string };

/** Post the run's previews (on the task it ran inside, if any), keep the first on its row, and say so on the task. */
function post(r: Row, t: ProjectTool, posts: Post[]) {
  const project = getProject(r.project_id);
  if (!project) return;
  const ids: string[] = [];
  for (const p of posts) {
    const res = addPreview(project, null, { ...p, task_id: r.task_id || null, caption: `Run of [[${t.id}]]${r.topic ? ` on: ${r.topic}` : ''}`.slice(0, 600), recipe: { command: t.command, notes: `Project tool "${t.name}"${t.folder ? ` in ${t.folder}` : ''}${t.host ? ` on ${t.host}` : ''}` } } as any);
    if (!('error' in res)) ids.push(res.id);
  }
  if (ids.length) setRun(Number(r.id), { preview_id: ids[0] });
  const task = r.task_id ? getTask(r.task_id) : null;
  if (task) {
    const fresh = runRow(Number(r.id));
    addTaskMessage(task, { author: 'system', name: 'Helm' }, `${fresh?.status === 'failed' ? 'Failed' : 'Ran'}: [[${t.id}]]${r.topic ? ` on ${r.topic}` : ''}.${ids.length ? ` ${ids.map((x) => `[[${x}]]`).join(' ')}` : ''}`, 'state');
  }
}

/** A job is a tool run's (hostjobs.ts isOwnJob): it outlives the director it is filed under. */
onOwnJobCheck((jobId) => !!get("SELECT 1 FROM project_tool_runs WHERE job_id = ? AND kind = 'command' AND status IN ('queued', 'running')", jobId));

/** A tool run's job lost at a restart (hostjobs.ts recoverJobs) or stopped with the project: the run ends, no agent told. */
onOwnJobLost((jobId, how) => {
  const r = get("SELECT id FROM project_tool_runs WHERE job_id = ? AND kind = 'command' AND status IN ('queued', 'running')", jobId);
  if (!r) return false;
  if (how === 'stopped') cancelRun(Number(r.id), 'Stopped: the project was stopped.');
  else void endRun(Number(r.id), 'Helm restarted while it ran; run it again.');
  return true;
});

/**
 * Cancel a run (the card's Cancel, or the project stopped): marked Cancelled first (so its job's end is not taken as
 * its result), its job stopped and its lease freed (or its parked job dropped and its queue place left), its workspace
 * ended.
 */
export function cancelRun(id: number, why = 'Cancelled.') {
  const r = runRow(id);
  if (!r || r.kind !== 'command' || !['starting', 'queued', 'running'].includes(r.status)) return;
  setRun(id, { status: 'cancelled', error: why, finished_at: now() });
  if (r.job_id) {
    const parked = get("SELECT * FROM parked_commands WHERE id = ? AND state = 'parked'", r.job_id);
    if (parked) {
      run("UPDATE parked_commands SET state = 'dropped' WHERE id = ?", parked.id);
      leaveOwnQueue(parked.agent_id, parked.host_id, parked.resource);
    }
    // Ends its row and frees its claim (an auto claim ends, or runs the next parked job), then stops it on its host.
    commandEnded(r.job_id, 'notification');
    cancelSupervised(r.job_id);
  }
  if (r.workspace_id) void endWorkspace(r.workspace_id, false).catch(() => {});
}

/** The user stopped the project: its tool runs are cancelled, and Helm's other own jobs (baselines) stopped. */
export function stopProjectRuns(projectId: string) {
  for (const r of all("SELECT id FROM project_tool_runs WHERE project_id = ? AND kind = 'command' AND status IN ('starting', 'queued', 'running')", projectId)) cancelRun(Number(r.id), 'Stopped: the project was stopped.');
  for (const a of all('SELECT id FROM agents WHERE project_id = ?', projectId)) releaseAgentClaims(a.id, true);
}

onToolRunOps({ start: startCommandRun, cancel: (id) => cancelRun(id), stopProject: stopProjectRuns });

export const STARTING_MS = 5 * 60_000;

/**
 * At runner start: runs nothing carries on any more fail with a plain reason and their workspace ends. One still
 * Starting after STARTING_MS (Helm restarted while it was being prepared, or the runner never took it); one Queued or
 * Running whose job is gone (neither parked nor running: its end never reached the run).
 */
export function sweepToolRuns(at = now()): number {
  let n = 0;
  for (const r of all("SELECT * FROM project_tool_runs WHERE kind = 'command' AND status IN ('starting', 'queued', 'running')")) {
    const id = Number(r.id);
    if (preparing.has(id)) continue;
    let why = '';
    if (r.status === 'starting') {
      if (Number(r.at) < at - STARTING_MS) why = 'Helm restarted before it started; run it again.';
    } else {
      const parked = r.job_id && get("SELECT 1 FROM parked_commands WHERE id = ? AND state = 'parked'", r.job_id);
      const running = r.job_id && get('SELECT 1 FROM running_commands WHERE id = ? AND ended_at IS NULL', r.job_id);
      if (!parked && !running) why = r.status === 'queued' ? 'Helm restarted while it waited for its host; run it again.' : 'Helm restarted while it ran; run it again.';
    }
    if (!why) continue;
    n++;
    void endRun(id, why);
  }
  return n;
}
