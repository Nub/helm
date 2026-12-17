import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { all, get, run, tx } from './db.ts';
import type { Row } from './db.ts';
import { addJournal, getProject, touchProject } from './store.ts';
import { dispatchWork, rootAgent, sendToAgent } from './agents.ts';
import { holdsNewWork, isStopped } from './projectmode.ts';
import { addTaskMessage, createTask, getTask, moveTask } from './tasks.ts';
import { setTouches, touchesOf } from './subagents.ts';
import { HELM_WORK_NOTE } from './specadherence.ts';
import { getChoice } from './settings.ts';
import { checksNote, declaredChecks, latestRun, runLine, startChecks } from './projectchecks.ts';
import { createRequest, withdrawRequest } from './requests.ts';
import { isOwnHelm } from './ownhelm.ts';

/**
 * The batch clerk: when the builder's batch ends (builder.ts batchNote), Helm starts the project's full checks on that
 * commit (projectchecks.ts; a commit already checked keeps its result). On a pass it does the project's step "After
 * checks pass" (Setup): nothing, or move a branch to the checked commit (never pushed, never the branch checked out).
 * For Helm's own project it also files one Update Helm request (update_helm), replacing an open one: only the user's
 * tap starts the update. A failure files its own fix task (fileFixTask): Routine, Scheduled at the top of the queue,
 * touching the failing test file and what the tasks since the last good run changed; the same failure adds to its open
 * fix task instead. The director is told in the batch record, not woken. A check that could not start still wakes the
 * director (its command is wrong, not the code). Stopped: nothing.
 */

const exec = promisify(execFile);
const git = async (path: string, args: string[]) => (await exec('git', ['-C', path, ...args], { timeout: 15_000 })).stdout.trim();

/** Start the batch's checks. Returns the line the batch record shows. */
export async function batchChecks(project: Row, taskIds: string[]): Promise<string> {
  if (!declaredChecks(project.id).full.length) return '';
  if (isStopped(project.id)) return 'Checks: not started, the project is stopped.';
  const res = await startChecks(project.id, (r) => void afterChecks(project.id, r, taskIds).catch(() => {}));
  if (res.started) return res.text.replace(/ You will be told.*$/, '');
  // Already checked (or running from the director's run_checks): a stored pass still takes the step for this batch.
  const commit = await git(project.path, ['rev-parse', 'HEAD']).catch(() => '');
  const stored = commit ? latestRun(project.id, commit) : undefined;
  if (stored?.status === 'passed') await afterChecks(project.id, { ...stored, commit: stored.commit_sha }, taskIds);
  return stored ? runLine({ ...stored, commit: stored.commit_sha }) : res.text;
}

/** A finished run: the step on a pass, the director on a failure. */
export async function afterChecks(projectId: string, r: Row, taskIds: string[]): Promise<void> {
  const project = getProject(projectId);
  if (!project || isStopped(projectId)) return;
  if (r.status === 'failed') {
    const { task, added } = await fileFixTask(project, r);
    noteInBatchRecord(projectId, `${runLine(r).split('\n')[0]} Helm ${added ? 'added it to' : 'filed'} [[${task.id}]] at the top of the queue.`);
    return;
  }
  if (r.status === 'not_run') {
    // Low disk: nothing was checked, so no task is blamed and no fix task filed; the next batch or run_checks tries this commit again.
    noteInBatchRecord(projectId, `${runLine(r).split('\n')[0]}`);
    return;
  }
  if (r.status !== 'passed') {
    await sendToAgent(rootAgent(project).id, checksNote(r), { kind: 'system', name: 'Helm' });
    return;
  }
  const branch = getChoice(projectId, 'after_checks');
  if (branch === 'nothing') return;
  const moved = await moveBranch(project.path, branch, r.commit_sha);
  if (moved) {
    await sendToAgent(rootAgent(project).id, `<helm-note kind="checks">${runLine(r)} Helm could not move branch ${branch}: ${moved}</helm-note>`, { kind: 'system', name: 'Helm' });
    return;
  }
  addJournal(projectId, null, 'status', `Checks passed; branch ${branch} moved to ${String(r.commit_sha).slice(0, 7)}`, '', null);
  if (isOwnHelm(project.path)) fileUpdateRequest(project, taskIds);
}

/** `git branch -f <name> <commit>` in the project folder; never the branch checked out. Returns an error, or null. */
export async function moveBranch(path: string, name: string, commit: string): Promise<string | null> {
  try {
    const current = await git(path, ['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => '');
    if (current === name) return `${name} is the branch checked out in the project folder.`;
    await git(path, ['branch', '-f', name, commit]);
    return null;
  } catch (err) {
    return String((err as { stderr?: string }).stderr || err).trim().slice(0, 300);
  }
}

/** Helm's own project: one open Update Helm request, listing every task finished since the user last updated. */
function fileUpdateRequest(project: Row, taskIds: string[]) {
  const open = all("SELECT id, payload FROM inbox WHERE project_id = ? AND status IN ('open','held') AND json_extract(payload, '$.update_batch') = 1", project.id);
  const earlier = open.flatMap((o) => (JSON.parse(o.payload || '{}').tasks as string[] | undefined) ?? []);
  const tasks = [...new Set([...earlier, ...taskIds])].filter((id) => get('SELECT 1 FROM tasks WHERE id = ?', id));
  for (const o of open) withdrawRequest(o.id, 'Replaced by a newer Update Helm request.');
  createRequest({
    projectId: project.id,
    agentId: null,
    kind: 'question',
    title: 'Update Helm',
    body: `The full checks passed and release points at the new commit. Finished since the last update:\n${tasks.map((id) => `- [[${id}]]`).join('\n')}`,
    options: [{ label: 'Not now' }],
    payload: { act: { kind: 'update_helm' }, update_batch: 1, tasks },
    importance: 3,
    blocking: false,
  });
}

const HELM = { author: 'system' as const, name: 'Helm' };

/** The first failing test an output names, and the test file it is in, from the common runners' reports. */
export function failingTest(output: string): { test: string; file: string } {
  const text = String(output ?? '');
  const fileRe = /(?:^|[\s(`'"])((?:[\w.-]+\/)*[\w.-]+\.(?:test|spec)\.[cm]?[jt]sx?|(?:[\w.-]+\/)*tests?\/[\w./-]+\.\w+)/m;
  let test = '';
  for (const line of text.split('\n')) {
    const m = /^\s*(?:✖|✗|×|not ok \d+ -|●)\s+(.+?)\s*(?:\(\d[\d.]*\s*m?s\))?\s*$/.exec(line) ?? /^\s*test (\S+) \.\.\. FAILED\s*$/.exec(line);
    if (!m) continue;
    const name = m[1].trim();
    if (fileRe.test(` ${name}`) && /^\S+$/.test(name)) continue; // the file's own line, not a test
    if (/^failing tests:?$/i.test(name)) continue;
    test = name;
    break;
  }
  const file = /test at ([^\s:]+):\d+/.exec(text)?.[1] ?? fileRe.exec(text)?.[1] ?? '';
  return { test: test.slice(0, 100), file };
}

const OPEN = "state NOT IN ('done','dropped')";

/** The files tasks changed, from the main line's commits that name them, else their touches. */
async function filesChangedBy(path: string, taskIds: string[]): Promise<string[]> {
  const files = new Set<string>();
  for (const id of taskIds.slice(-10)) {
    const out = await git(path, ['log', '-n', '30', '--fixed-strings', `--grep=${id}`, '--name-only', '--format=']).catch(() => '');
    const named = out.split('\n').map((l) => l.trim()).filter(Boolean);
    const t = getTask(id);
    for (const f of named.length ? named : t ? touchesOf(t) : []) files.add(f);
  }
  return [...files];
}

/**
 * A failed full check: one Routine fix task at the top of the queue, Scheduled (Waiting while the project holds new
 * work), titled with the check and the failing test, with the last output, the commit and the tasks finished since the
 * last good run. The same failure with an open fix task adds to it instead.
 */
export async function fileFixTask(project: Row, r: Row): Promise<{ task: Row; added: boolean }> {
  const { test, file } = failingTest(r.output);
  const title = `Fix failing check "${r.failed_check}"${test ? `: ${test}` : ''}`.slice(0, 140);
  let since: string[] = [];
  try {
    const v = JSON.parse(r.since_tasks || '[]');
    if (Array.isArray(v)) since = v.map(String);
  } catch {}
  const commit = String(r.commit_sha ?? r.commit).slice(0, 7);
  const output = String(r.output ?? '').slice(-1500);
  const touches = [...new Set([...(file ? [file] : []), ...(await filesChangedBy(project.path, since))])];
  const sinceLine = since.length ? `Tasks finished since the last good run: ${since.map((id) => `[[${id}]]`).join(', ')}.` : 'No tasks are named: no earlier run passed, or none finished since.';
  const open = get(`SELECT * FROM tasks WHERE project_id = ? AND kind = 'task' AND title = ? AND ${OPEN} ORDER BY created_at DESC LIMIT 1`, project.id, title);
  if (open) {
    addTaskMessage(open, HELM, `It failed again on ${commit}. ${sinceLine}\nLast output:\n${output}`, 'state');
    const more = [...new Set([...touchesOf(open), ...touches])];
    if (more.length !== touchesOf(open).length) setTouches(open.id, more);
    return { task: getTask(open.id)!, added: true };
  }
  const command = declaredChecks(project.id).full.find((c) => c.name === r.failed_check)?.command ?? '';
  const brief = [
    `The full check "${r.failed_check}" failed on the main line at ${commit}${test ? `, at the test "${test}"` : ''}${file ? ` (${file})` : ''}. Make it pass again without weakening the test, unless the test itself is wrong.`,
    sinceLine,
    `Last output:\n\`\`\`\n${output}\n\`\`\``,
    '## Done when\n1. The check passes on the main line.',
  ].join('\n\n');
  const held = holdsNewWork(project.id);
  const t = createTask(project.id, { title, description: brief, state: held ? 'waiting' : 'scheduled', origin: 'user', origin_note: HELM_WORK_NOTE }, HELM);
  if (touches.length) setTouches(t.id, touches);
  const top = Math.max(4, Number(get(`SELECT MAX(importance) AS m FROM tasks WHERE project_id = ? AND kind = 'task' AND ${OPEN}`, project.id)?.m ?? 0));
  tx(() => {
    run(
      'UPDATE tasks SET check_how = ?, tier = ?, tier_reason = ?, importance = ?, importance_reason = ? WHERE id = ?',
      command ? `The full check "${r.failed_check}" passes: ${command}` : `The full check "${r.failed_check}" passes.`,
      'routine', 'a failing check with its output', top, 'A failed full check on the main line', t.id,
    );
  });
  moveTask(getTask(t.id)!, 'top');
  if (held) addTaskMessage(t, HELM, 'Added as Waiting: the project is not running. Schedule it once you resume.', 'state');
  else dispatchWork(project.id);
  return { task: getTask(t.id)!, added: false };
}

/** A line added to the latest batch record (the journal entry the builder's batch wrote), else a record of its own. */
function noteInBatchRecord(projectId: string, line: string) {
  const rec = get("SELECT id, body FROM journal WHERE project_id = ? AND title LIKE 'Batch:%' ORDER BY ts DESC, id DESC LIMIT 1", projectId);
  if (rec) {
    run('UPDATE journal SET body = ? WHERE id = ?', `${rec.body}\n${line}`, rec.id);
    touchProject(projectId);
  } else addJournal(projectId, null, 'status', 'Checks failed', line);
}
