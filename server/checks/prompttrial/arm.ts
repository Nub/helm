// One arm of the prompt trial (server/checks/prompttrial.ts runs it; not meant to be run by hand): a real builder on one
// past task, in an in-process scratch Helm built from a backup of the database, with the project pointed at a clone of
// its repository at the task's base commit. Runs from the trial's patched copy of the code (see prompttrial.ts), where
// HELM_TRIAL_SHORT swaps the builder's system prompt for the short one and HELM_TRIAL keeps the director asleep.
//
//   node <code>/server/checks/prompttrial/arm.ts --db base.db --task <id> --repo <clone> --arm today|short --out result.json
//       --claude <path> [--minutes 60] [--cap 4000000]
import '../../testenv.ts';
import { SCRATCH } from '../../testenv.ts';
import { DatabaseSync, backup } from 'node:sqlite';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { ARM_VAR, killMarked } from './stop.ts';

const arg = (k: string) => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const need = (k: string) => arg(k) ?? (() => { throw new Error(`${k} is required`); })();
const taskId = need('--task');
const repo = need('--repo');
const armName = need('--arm');
const outFile = need('--out');
const MINUTES = Number(arg('--minutes') ?? 60);
const CAP = Number(arg('--cap') ?? 4e6);
// testenv cleared every HELM_ variable: the trial's own are set here, before the server's modules load.
process.env.HELM_CLAUDE_PATH = need('--claude');
process.env.HELM_TRIAL = '1';
if (armName === 'short') process.env.HELM_TRIAL_SHORT = '1';
// What its builders start (scratch Helms, servers, tests) carries its marker: gone when it ends, and it ends when the trial
// that started it is gone (prompttrial/stop.ts).
const marker = process.env[ARM_VAR];
if (marker) {
  process.on('exit', () => void killMarked(marker));
  const parent = process.ppid;
  setInterval(() => process.ppid !== parent && process.exit(1), 2000).unref();
}

const from = new DatabaseSync(need('--db'), { readOnly: true });
await backup(from, join(SCRATCH, 'helm.db'));
from.close();

const db = await import('../../db.ts');
const { getProject, getAgent, projectStructure } = await import('../../store.ts');
const { getTask } = await import('../../tasks.ts');
const { startBuilder } = await import('../../dispatch.ts');
const runtime = await import('../../runtime.ts');
const { buildSystemPrompt } = await import('../../structure.ts');
const { hostsPromptSection } = await import('../../hosts.ts');
const { knowledgeForPrompt } = await import('../../knowledge.ts');
const { startJobPolling, stopJobPolling } = await import('../../hostjobs.ts');
const { workInHand } = await import('../../busy.ts');
const { run, all, get } = db;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tryRun = (sql: string, ...p: any[]) => {
  try {
    run(sql, ...p);
  } catch {}
};

// ---------------------------------------------------------------------------------------------------- the scratch Helm
const task0 = get('SELECT * FROM tasks WHERE id = ?', taskId);
if (!task0) throw new Error(`no task ${taskId}`);
const projectId = String(task0.project_id);
run('UPDATE projects SET path = ? WHERE id = ?', repo, projectId);
run('UPDATE projects SET archived = 1 WHERE id != ?', projectId);
// Nobody else runs, and no live session is ever resumed from here.
run('UPDATE agents SET session_id = NULL');
run("UPDATE agents SET status = 'closed' WHERE parent_id IS NOT NULL AND status != 'closed'");
run("UPDATE tasks SET state = 'paused' WHERE state IN ('scheduled', 'active') AND id != ?", taskId);
for (const t of ['host_claims', 'host_jobs', 'parked_commands', 'heavy_jobs', 'running_commands', 'resource_queue', 'slot_waits', 'runner_commands']) tryRun(`DELETE FROM ${t}`);
// The task as it was before anyone worked it: what its builder did then (check runs, discoveries, previews, worklist,
// requests) would pass its gates now.
for (const t of ['check_runs', 'task_discoveries', 'previews', 'checklist', 'journal', 'consults', 'task_progress', 'agent_task_status', 'fix_reminders', 'task_rework', 'builder_batch', 'tile_checks', 'inbox']) tryRun(`DELETE FROM ${t} WHERE task_id = ?`, taskId);
run(
  "UPDATE tasks SET state = 'scheduled', driver_agent_id = NULL, done_when_ticks = NULL, check_not_run = NULL, started_at = NULL, finished_at = NULL, active_ms = 0, active_since = NULL, status_summary = '', conclusion = '', revisit_count = 0, paused_by = NULL, paused_from = NULL WHERE id = ?",
  taskId,
);

// The director sleeps: whatever reaches it (questions, task done, reports) is logged here; open questions get one fixed
// answer, the same in both arms.
const toDirector: { at: number; from: string; text: string }[] = [];
(globalThis as any).__trialDirector = (_id: string, text: string, sender: { name: string }) => void toDirector.push({ at: Date.now(), from: sender?.name ?? '?', text: text.slice(0, 2000) });
const ANSWER = 'There is no director in this run (a trial). Decide it yourself within the task as written, say what you chose in your report, and carry on.';

startJobPolling();
const project = getProject(projectId)!;
const started = Date.now();
const builder = await startBuilder(project, getTask(taskId)!);
const agentId = String(builder.id);

// The system prompt this arm's builder got, and today's, for the record.
const structure = projectStructure(project);
const role = structure.roles.find((r) => r.id === builder.role_id)!;
const parent = getAgent(String(builder.parent_id));
const promptNow = () => buildSystemPrompt(getProject(projectId)!, structure, role, getAgent(agentId)!, parent, hostsPromptSection(projectId), knowledgeForPrompt(projectId, getAgent(agentId)!));
const given = promptNow();
const short = process.env.HELM_TRIAL_SHORT;
delete process.env.HELM_TRIAL_SHORT;
const today = promptNow();
process.env.HELM_TRIAL_SHORT = '1';
if (!short) delete process.env.HELM_TRIAL_SHORT;
writeFileSync(outFile.replace(/\.json$/, '.prompt.md'), given);

// ---------------------------------------------------------------------------------------------------- watch it
const counted = () => Number(get('SELECT COALESCE(SUM(tokens), 0) AS n FROM token_usage WHERE agent_id = ?', agentId)!.n);
let outcome = 'timeout';
let idleSince = 0;
while (Date.now() - started < MINUTES * 60_000) {
  await sleep(3000);
  const t = getTask(taskId)!;
  if (t.state === 'done') {
    outcome = 'done';
    break;
  }
  for (const c of all("SELECT * FROM consults WHERE asker_id = ? AND status = 'open'", agentId)) {
    run("UPDATE consults SET status = 'answered', answer = ?, answered_at = ? WHERE id = ?", ANSWER, db.now(), c.id);
    await runtime.sendToAgent(agentId, `<manager-answer>\n${ANSWER}\n</manager-answer>`, { kind: 'agent', name: String(parent?.name ?? 'Director') });
  }
  if (counted() > CAP) {
    outcome = 'capped';
    break;
  }
  const a = getAgent(agentId)!;
  if (a.status === 'closed' || a.status === 'done') {
    outcome = 'closed';
    break;
  }
  const live = runtime.liveAgentIds().has(agentId);
  const busy = live && !['idle'].includes(String(a.status));
  const jobs = Number(get("SELECT COUNT(*) AS n FROM host_jobs WHERE agent_id = ? AND state IN ('running','parked','queued')", agentId)?.n ?? 0);
  // Work in hand between turns (a background command, a host claim, a subagent: busy.ts) wakes it later.
  const inHand = a.status === 'idle' ? workInHand(a) : null;
  if (busy || jobs || inHand) idleSince = 0;
  else if (!idleSince) idleSince = Date.now();
  // Ended its turn without finishing, with nothing that will wake it: what a builder would do with no watchdog.
  else if (Date.now() - idleSince > (live ? 600_000 : 90_000)) {
    outcome = 'stopped';
    break;
  }
}
// Closed by its own accepted complete_task, the task's done state written just after.
if (outcome === 'closed') {
  await sleep(3000);
  if (getTask(taskId)!.state === 'done') outcome = 'done';
}
const wallMs = Date.now() - started;
if (outcome !== 'done' && outcome !== 'closed') await runtime.closeAgent(agentId, 'closed').catch(() => {});
stopJobPolling();

// ---------------------------------------------------------------------------------------------------- what it did
const usage = all('SELECT * FROM token_usage WHERE agent_id = ?', agentId);
const kinds = { counted: 0, new: 0, writes: 0, rereads: 0, out: 0, subagent: 0 };
for (const r of usage) {
  const c = Number(r.tokens);
  const out = Number(r.work_out ?? 0);
  const neu = r.work_in == null ? Math.max(0, c - out) : Number(r.work_in);
  const writes = Math.max(0, c - neu - out);
  kinds.counted += c;
  kinds.new += neu;
  kinds.out += out;
  kinds.writes += writes;
  kinds.rereads += Math.max(0, Number(r.resent ?? 0) - writes);
  if (r.who === 'subagent') kinds.subagent += c;
}
const parse = (s: string) => {
  try {
    return JSON.parse(s);
  } catch {
    return {};
  }
};
const events = all('SELECT kind, data FROM events WHERE agent_id = ? ORDER BY id', agentId).map((e) => ({ kind: String(e.kind), data: parse(String(e.data)) }));
const tools: Record<string, number> = {};
for (const e of events) if (e.kind === 'tool') tools[String(e.data.name).replace(/^mcp__helm__/, '')] = (tools[String(e.data.name).replace(/^mcp__helm__/, '')] ?? 0) + 1;
const completeIds = new Set(events.filter((e) => e.kind === 'tool' && /complete_task$/.test(String(e.data.name))).map((e) => e.data.id));
const completeResults = events.filter((e) => e.kind === 'tool_result' && completeIds.has(e.data.id)).map((e) => String(e.data.text ?? '').slice(0, 600));
const worklist = all('SELECT state FROM checklist WHERE agent_id = ?', agentId);
const finalTask = getTask(taskId)!;
const result = {
  task: taskId,
  arm: armName,
  outcome,
  wallMs,
  tokens: kinds,
  turns: events.filter((e) => e.kind === 'result').length,
  toolCalls: events.filter((e) => e.kind === 'tool').length,
  tools,
  helm: {
    worklistItems: worklist.length,
    worklistDone: worklist.filter((w) => w.state === 'done').length,
    worklistUpdates: (tools.worklist_set ?? 0) + (tools.worklist_update ?? 0),
    previews: Number(get('SELECT COUNT(*) AS n FROM previews WHERE agent_id = ?', agentId)!.n),
    journal: Number(get('SELECT COUNT(*) AS n FROM journal WHERE agent_id = ?', agentId)!.n),
    discoveries: Number(get('SELECT COUNT(*) AS n FROM task_discoveries WHERE agent_id = ?', agentId)!.n),
    knowledge: Number(get('SELECT COUNT(*) AS n FROM knowledge_notes WHERE added_agent = ? OR updated_agent = ?', agentId, agentId)!.n),
    doneWhenTicks: String(finalTask.done_when_ticks ?? ''),
    completeCalls: completeIds.size,
    completeRefusals: Math.max(0, completeIds.size - (outcome === 'done' ? 1 : 0)),
    askManager: tools.ask_manager ?? 0,
    subagents: tools.Agent ?? 0,
  },
  summary: String(finalTask.status_summary ?? ''),
  lastResult: String(getAgent(agentId)?.last_result ?? '').slice(0, 3000),
  completeResults,
  toDirector,
  promptWords: { given: given.split(/\s+/).length, today: today.split(/\s+/).length },
};
writeFileSync(outFile, JSON.stringify(result, null, 1));
await runtime.shutdownAll().catch(() => {});
process.exit(0);
