import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { addColumn, all, db, get, newId, now, run } from './db.ts';
import type { Row } from './db.ts';
import { touchProject } from './store.ts';

/**
 * Commands and heavy jobs: what Helm knows about the shell commands agents run, so waiting on them costs nothing.
 *
 * - Every Bash call is a row in running_commands from its start to its end (its result, or for a background command
 *   the SDK's task_notification), on the task it runs for: the task card lists the running ones with host and elapsed
 *   time. When it ends its duration is kept per project and command (command_durations): the last one is what Helm
 *   expects next time.
 * - A command that took over LONG_MS last time is a heavy job (a build, a suite, a render). The builder's Bash calls
 *   pass bashCheck: a heavy job starts in the background (so light work fills the wait) and under a heavy claim on a
 *   host (claim_host heavy: true, or a resource lease like a GPU; hosts.ts): one heavy job at a time on each host, across
 *   every project, queued when busy. The command is bound to that lease, which is renewed while the command runs.
 * - heavy_jobs keeps each heavy claim from when it was first asked for (a refusal: no host free) to its start and
 *   end. A job that queued records how long a host of the project sat free meanwhile (free_ms); telemetry sums it
 *   per task, with the time commands ran while nothing else was in hand (idleWaitMs).
 */

db.exec(`
CREATE TABLE IF NOT EXISTS command_durations (
  project_id TEXT NOT NULL,
  key TEXT NOT NULL,
  ms INTEGER NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (project_id, key)
);
CREATE TABLE IF NOT EXISTS running_commands (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  session_agent_id TEXT NOT NULL,
  task_id TEXT,
  command TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  host_id TEXT,
  host_name TEXT,
  claim_id TEXT,
  background INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE INDEX IF NOT EXISTS running_commands_task ON running_commands(task_id, ended_at);
CREATE INDEX IF NOT EXISTS running_commands_session ON running_commands(session_agent_id, ended_at);
CREATE TABLE IF NOT EXISTS heavy_jobs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  task_id TEXT,
  host_id TEXT,
  asked_at INTEGER NOT NULL,
  started_at INTEGER,
  ended_at INTEGER,
  free_ms INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS heavy_jobs_task ON heavy_jobs(task_id);
CREATE TABLE IF NOT EXISTS parked_commands (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  task_id TEXT,
  command TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  cwd TEXT NOT NULL,
  host_id TEXT NOT NULL,
  resource TEXT NOT NULL,
  estimate_ms INTEGER,
  parked_at INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'parked'
);
CREATE INDEX IF NOT EXISTS parked_commands_agent ON parked_commands(agent_id, state);
`);
/** Columns added after the tables first shipped. */
for (const [table, column, decl] of [
  ['command_durations', 'recent', "TEXT NOT NULL DEFAULT '[]'"],
  ['running_commands', 'estimate_ms', 'INTEGER'],
  ['running_commands', 'output_file', 'TEXT'],
  ['running_commands', 'progress_n', 'INTEGER'],
  ['running_commands', 'progress_total', 'INTEGER'],
  ['running_commands', 'step', 'TEXT'],
  ['running_commands', 'helm_run', 'INTEGER NOT NULL DEFAULT 0'],
  // A job Helm stopped (hostsupervise.ts): the banner's line, shown until the agent acts (stop_seen).
  ['running_commands', 'stopped', 'TEXT'],
  ['running_commands', 'stop_seen', 'INTEGER NOT NULL DEFAULT 0'],
] as const) {
  addColumn(table, column, decl);
}

/** A command that took longer than this last time is a heavy job. */
export const LONG_MS = 60_000;

/** The job settings a command may carry as leading variables: HELM_RESOURCE=gpu HELM_HOST=buildbox HELM_ESTIMATE_MIN=20 HELM_MAX_MIN=600 HELM_RETRY=1. */
const JOB_VAR = /(?:^|(?<=[\s;&|(]))HELM_(RESOURCE|HOST|ESTIMATE_MIN|MAX_MIN|RETRY)=("[^"]*"|'[^']*'|[^\s;&|]+)\s*/g;

/** What identifies "the same command" next time: without a leading cd or job variables, whitespace collapsed. */
export function commandKey(command: string): string {
  return String(command ?? '').replace(JOB_VAR, '').replace(/^\s*cd\s+\S+\s*(&&|;)\s*/, '').replace(/\s+/g, ' ').trim().slice(0, 300);
}

/** none: marked HELM_RESOURCE=none (the agent says it needs no GPU); resource is then null. */
export type JobSpec = { resource: string | null; host: string | null; estimateMs: number | null; maxMs: number | null; retry: boolean; none: boolean };

/** The resource, host and estimate a command names (job variables, or the target of an ssh to a host). */
export function jobSpec(command: string): JobSpec {
  const c = String(command ?? '');
  const vars: Record<string, string> = {};
  for (const m of c.matchAll(JOB_VAR)) vars[m[1]] = m[2].replace(/^["']|["']$/g, '');
  const ssh = /(?:^|[\s;&|(])ssh\s+(?:-[A-Za-z]+\s+(?:\S+\s+)?)*([A-Za-z0-9_][\w.@:-]*)/.exec(c)?.[1] ?? null;
  const est = Number(vars.ESTIMATE_MIN);
  const max = Number(vars.MAX_MIN);
  const res = vars.RESOURCE?.toLowerCase() || null;
  return {
    resource: res === 'none' ? null : res, host: vars.HOST || ssh, estimateMs: Number.isFinite(est) && est > 0 ? Math.round(est * 60_000) : null,
    maxMs: Number.isFinite(max) && max > 0 ? Math.round(max * 60_000) : null, retry: vars.RETRY === '1', none: res === 'none',
  };
}

/** How long this command took the last time it ran in the project, or null. */
export function lastDuration(projectId: string, command: string): number | null {
  const r = get('SELECT ms FROM command_durations WHERE project_id = ? AND key = ?', projectId, commandKey(command));
  return r ? Number(r.ms) : null;
}

/** Runs of a command kept for its estimate. */
const RECENT = 5;
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : Math.round((s[s.length / 2 - 1] + s[s.length / 2]) / 2)) : null;
};

/** What a command is expected to take: the estimate it names, else the median of its last runs, else null. */
export function estimateMs(projectId: string, command: string): number | null {
  const named = jobSpec(command).estimateMs;
  if (named) return named;
  const r = get('SELECT ms, recent FROM command_durations WHERE project_id = ? AND key = ?', projectId, commandKey(command));
  if (!r) return null;
  let recent: number[] = [];
  try {
    recent = (JSON.parse(String(r.recent ?? '[]')) as unknown[]).map(Number).filter((n) => Number.isFinite(n));
  } catch {}
  return median(recent) ?? Number(r.ms);
}

/** The last "HELM-PROGRESS n/N step" line in a command's output: progress and the current step, or null. */
export function parseProgress(text: string): { n: number; total: number; step: string } | null {
  let last: RegExpExecArray | null = null;
  const re = /HELM-PROGRESS\s+(\d+)\s*\/\s*(\d+)[ \t]*([^\r\n]*)/g;
  for (let m = re.exec(String(text ?? '')); m; m = re.exec(String(text ?? ''))) last = m;
  if (!last) return null;
  const total = Number(last[2]);
  if (!total) return null;
  return { n: Math.min(Number(last[1]), total), total, step: last[3].trim().slice(0, 120) };
}

const minutes = (ms: number) => (ms >= 90_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)} s`);

/** Leases an agent holds (the heavy slot or another resource, hosts.ts): a heavy job runs under one, which covers several commands in a row. */
export function leasesHeld(agentId: string): Row[] {
  return all('SELECT c.id, c.host_id, c.resource, c.auto, h.name FROM host_claims c JOIN hosts h ON h.id = c.host_id WHERE c.agent_id = ? AND c.resource IS NOT NULL ORDER BY c.auto DESC, c.created_at', agentId);
}

/** Calls Helm refused (PreToolUse): their start and result are not a run of the command. Runner only, short-lived. */
const refused = new Set<string>();
export function commandRefused(toolUseId: string | undefined) {
  if (!toolUseId) return;
  refused.add(toolUseId);
  if (refused.size > 500) refused.delete(refused.values().next().value!);
  const r = get('SELECT project_id FROM running_commands WHERE id = ? AND ended_at IS NULL', toolUseId);
  if (r) {
    run('DELETE FROM running_commands WHERE id = ?', toolUseId);
    touchProject(r.project_id);
  }
}

/**
 * A builder is about to run a shell command: null to let it, or why not. A command known to be long starts in the
 * background; the claim it runs under is Helm's to take (hostjobs.ts jobGate).
 */
export function bashCheck(agent: Row, input: Row): string | null {
  const command = String(input.command ?? '');
  if (input.run_in_background !== true) {
    const wait = waitSeconds(command);
    if (wait > WAIT_LOOP_S) return `This waits ${Number.isFinite(wait) ? `up to ${minutes(wait * 1000)}` : 'with no bound'} (a sleep or poll loop). Run it in the background and carry on: run_in_background: true (or a Helm job on a host), then do other work or end your turn; Helm tells you when it ends. A wait of up to ${WAIT_LOOP_S} s is fine, e.g. one bounded by timeout ${WAIT_LOOP_S}.`;
  }
  const last = lastDuration(agent.project_id, command);
  if (last === null || last <= LONG_MS) return null;
  if (input.run_in_background !== true) {
    return `This command took ${minutes(last)} last time. Start it with run_in_background: true and carry on with work that does not need its result (reading, the next part, a light subagent); come back to it when it finishes.`;
  }
  return null;
}

/** Whether a command needs a claim: known heavy (over LONG_MS last time) or naming a resource. */
export function needsClaim(projectId: string, command: string): boolean {
  const spec = jobSpec(command);
  if (spec.resource) return true;
  const last = lastDuration(projectId, command);
  return last !== null && last > LONG_MS;
}

/** A foreground wait (sleep or poll loop) longer than this, in seconds, is refused: run it in the background instead. */
export const WAIT_LOOP_S = 30;

const UNIT: Record<string, number> = { '': 1, s: 1, m: 60, h: 3600, d: 86400 };
const seconds = (n: string, unit: string) => Number(n) * (UNIT[unit] ?? 1);

/**
 * How long a command may sit waiting, in seconds, from its sleeps and poll loops: 0 when it does not sleep. A while or
 * until loop that sleeps has no bound (Infinity); a for loop sleeps once per item; a timeout around a poll bounds it.
 * Only sleeps count, so ordinary loops and long builds are never taken for waits.
 */
export function waitSeconds(command: string): number {
  const c = String(command ?? '');
  const sleeps = [...c.matchAll(/(?:^|[\s;&|(`'"])sleep\s+((?:\d+(?:\.\d+)?[smhd]?\s*)+)/g)].map((m) =>
    [...m[1].matchAll(/(\d+(?:\.\d+)?)([smhd]?)/g)].reduce((s, x) => s + seconds(x[1], x[2]), 0),
  );
  const sum = sleeps.reduce((a, b) => a + b, 0);
  if (!sum) return 0;
  let wait = sum;
  if (/\b(while|until)\b[\s\S]*\bdo\b/.test(c)) wait = Infinity;
  else {
    const loop = /\bfor\s+\w+\s+in\s+([^;\n]*?)\s*(?:;|\n)\s*do\b/.exec(c);
    if (loop) {
      const items = loop[1].trim();
      const brace = /^\{(\d+)\.\.(\d+)\}$/.exec(items);
      const seq = /^\$\(seq\s+(?:(\d+)\s+)?(?:\d+\s+)?(\d+)\)$/.exec(items);
      const n = brace ? Math.abs(Number(brace[2]) - Number(brace[1])) + 1 : seq ? Number(seq[2]) - Number(seq[1] ?? 1) + 1 : items.split(/\s+/).filter(Boolean).length;
      wait = Math.max(1, n) * sum;
    }
  }
  const t = /\btimeout\s+(?:-\S+\s+(?:\d+\s+)?)*(\d+(?:\.\d+)?)([smhd]?)(?=\s)/.exec(c);
  return t ? Math.min(wait, seconds(t[1], t[2])) : wait;
}

/**
 * A Bash call started (its tool_use event): `agent` is whose call it is (a subagent's row for its calls), `session` the
 * session's agent. Returns whether it is new (a repeated event for the same call changes nothing).
 */
export function commandStarted(agent: Row, session: Row, toolUseId: string, input: Row): boolean {
  const command = String(input?.command ?? '');
  if (!toolUseId || !command.trim() || refused.has(toolUseId)) return false;
  const leases = leasesHeld(session.id);
  // The agent acts: a job Helm stopped for it leaves its banner.
  run('UPDATE running_commands SET stop_seen = 1 WHERE session_agent_id = ? AND stopped IS NOT NULL AND stop_seen = 0', session.id);
  // A claim Helm took for this command (an auto one nothing runs under yet) comes first.
  const wantsClaim = input.run_in_background === true || needsClaim(agent.project_id, command);
  const auto = !wantsClaim ? undefined : leases.find((c) => c.auto && !get('SELECT 1 FROM running_commands WHERE claim_id = ? AND ended_at IS NULL', c.id));
  const claim = auto ?? leases[0];
  const last = lastDuration(agent.project_id, command);
  // Bound to a lease the session holds when the command is not known to be short.
  const bind = auto ?? (claim && (last === null ? input.run_in_background === true : last > LONG_MS) ? claim : undefined);
  const res = run(
    'INSERT OR IGNORE INTO running_commands (id, project_id, agent_id, session_agent_id, task_id, command, label, host_id, host_name, claim_id, background, started_at, estimate_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
    toolUseId, agent.project_id, agent.id, session.id, agent.task_id ?? null, command.slice(0, 2000), String(input.description ?? '').slice(0, 200), bind?.host_id ?? null, bind?.name ?? null, bind?.id ?? null,
    input.run_in_background === true ? 1 : 0, now(), estimateMs(agent.project_id, command),
  );
  touchProject(agent.project_id);
  return Number(res.changes) > 0;
}

/** Hooks set by hosts.ts (the claim to release) without a circular import. */
let releaseClaim: (claimId: string) => void = () => {};
export const onCommandClaimEnd = (fn: (claimId: string) => void) => {
  releaseClaim = fn;
};

/**
 * A command ended: `how` is 'result' (its tool_result: the end of a foreground command, nothing for a background one)
 * or 'notification' (a background command's end). Its duration is remembered; a lease it ran under stays (hosts.ts sweeps it).
 */
export function commandEnded(toolUseId: string | undefined, how: 'result' | 'notification', text = ''): boolean {
  if (!toolUseId) return false;
  const r = get('SELECT * FROM running_commands WHERE id = ? AND ended_at IS NULL', toolUseId);
  if (!r) return false;
  if (how === 'result' && r.background) {
    // The launch result says where the output goes: read for HELM-PROGRESS lines while it runs (pollProgress).
    const file = /Output is being written to:\s*(\S+?\.output)\b/.exec(text)?.[1];
    if (file && !r.output_file) run('UPDATE running_commands SET output_file = ? WHERE id = ?', file, r.id);
    return false;
  }
  const ms = Math.max(0, now() - Number(r.started_at));
  run('UPDATE running_commands SET ended_at = ? WHERE id = ?', now(), r.id);
  const key = commandKey(r.command);
  let recent: number[] = [];
  try {
    recent = JSON.parse(String(get('SELECT recent FROM command_durations WHERE project_id = ? AND key = ?', r.project_id, key)?.recent ?? '[]'));
  } catch {}
  recent = [...recent, ms].slice(-RECENT);
  run('INSERT INTO command_durations (project_id, key, ms, at, recent) VALUES (?,?,?,?,?) ON CONFLICT(project_id, key) DO UPDATE SET ms = excluded.ms, at = excluded.at, recent = excluded.recent', r.project_id, key, ms, now(), JSON.stringify(recent));
  if (r.claim_id) releaseClaim(r.claim_id);
  touchProject(r.project_id);
  return true;
}

/**
 * A session ended or was stopped: its commands stopped with it (no duration is learned from a cut-off run). Commands
 * Helm runs itself (hostjobs.ts) outlive the session.
 */
export function endCommandsOf(sessionAgentId: string) {
  const open = all('SELECT id, project_id, claim_id FROM running_commands WHERE session_agent_id = ? AND ended_at IS NULL AND helm_run = 0', sessionAgentId);
  for (const r of open) {
    run('UPDATE running_commands SET ended_at = ? WHERE id = ?', now(), r.id);
    if (r.claim_id) releaseClaim(r.claim_id);
  }
  if (open.length) touchProject(open[0].project_id);
}

/** Whether a session has a command running (started within the last two hours): its process must stay open for it. */
export const hasRunningCommands = (sessionAgentId: string) => !!get('SELECT 1 FROM running_commands WHERE session_agent_id = ? AND ended_at IS NULL AND started_at > ?', sessionAgentId, now() - 2 * 3600_000);

/** At boot no command of a session runs (Helm's own jobs are hostjobs.ts recoverJobs'). */
export function recoverCommands() {
  run('UPDATE running_commands SET ended_at = ? WHERE ended_at IS NULL AND helm_run = 0', now());
  run('UPDATE heavy_jobs SET ended_at = ? WHERE ended_at IS NULL AND started_at IS NOT NULL', now());
}

const COMMAND_VIEW = `SELECT r.id, r.agent_id, a.name AS agent_name, r.task_id, t.title AS task_title, r.project_id, p.name AS project_name, r.command, r.label, r.host_id, r.host_name, r.background, r.started_at,
  r.estimate_ms AS expected_ms, r.progress_n, r.progress_total, r.step, r.helm_run, r.stopped,
  (SELECT c.resource FROM host_claims c WHERE c.id = r.claim_id) AS resource
  FROM running_commands r LEFT JOIN agents a ON a.id = r.agent_id LEFT JOIN tasks t ON t.id = r.task_id LEFT JOIN projects p ON p.id = r.project_id`;

/** Running, or stopped by Helm (hostsupervise.ts) and not yet acted on by its agent (within two hours). */
const SHOWN = '(r.ended_at IS NULL OR (r.stopped IS NOT NULL AND r.stop_seen = 0 AND r.ended_at > ?))';

/** The commands running for a task now (and jobs Helm stopped that its agent has not acted on), oldest first: what the task card lists. */
export function runningCommands(taskId: string): Row[] {
  return all(`${COMMAND_VIEW} WHERE r.task_id = ? AND ${SHOWN} ORDER BY r.started_at`, taskId, now() - 2 * 3600_000);
}

/** A job: a command on a host (under a lease) or one Helm expects to take over LONG_MS. */
const isJob = (r: Row) => !!r.host_id || Number(r.expected_ms ?? 0) > LONG_MS || r.progress_total != null;

/** Jobs running now, for Home and Hosts (all projects, or one), oldest first. */
export function runningJobs(projectId?: string): Row[] {
  return all(`${COMMAND_VIEW} WHERE ${SHOWN} AND (r.started_at > ? OR r.helm_run = 1)${projectId ? ' AND r.project_id = ?' : ''} ORDER BY r.started_at`, now() - 2 * 3600_000, now() - 2 * 3600_000, ...(projectId ? [projectId] : [])).filter(isJob);
}


/** The tail of a file (its last `bytes`), or '' when it cannot be read. */
function tail(file: string, bytes = 8192): string {
  try {
    const size = statSync(file).size;
    const fd = openSync(file, 'r');
    try {
      const len = Math.min(bytes, size);
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, size - len);
      return buf.toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return '';
  }
}

/** Runner, every few seconds: the HELM-PROGRESS lines of running commands' output, onto their rows. */
export function pollProgress() {
  for (const r of all('SELECT id, project_id, output_file, progress_n, progress_total, step FROM running_commands WHERE ended_at IS NULL AND output_file IS NOT NULL')) {
    const p = parseProgress(tail(String(r.output_file)));
    if (!p || (p.n === r.progress_n && p.total === r.progress_total && p.step === r.step)) continue;
    run('UPDATE running_commands SET progress_n = ?, progress_total = ?, step = ? WHERE id = ?', p.n, p.total, p.step, r.id);
    touchProject(r.project_id);
  }
}

// ---------- heavy jobs ----------

/** A heavy claim was refused (no room on that host): the job queues from now, once per agent and task. */
export function heavyAsked(agent: Row) {
  if (get('SELECT 1 FROM heavy_jobs WHERE agent_id = ? AND started_at IS NULL AND ended_at IS NULL', agent.id)) return;
  run('INSERT INTO heavy_jobs (id, project_id, agent_id, task_id, asked_at) VALUES (?,?,?,?,?)', newId('hj'), agent.project_id, agent.id, agent.task_id ?? null, now());
}

/**
 * Time within [from, to] during which at least one of `hostIds` ran no heavy job. Exact, from the heavy_jobs
 * intervals.
 */
export function hostFreeMs(hostIds: string[], from: number, to: number): number {
  if (!hostIds.length || to <= from) return 0;
  const jobs = all(`SELECT host_id, started_at, COALESCE(ended_at, ?) AS ended_at FROM heavy_jobs WHERE started_at IS NOT NULL AND host_id IN (${hostIds.map(() => '?').join(',')}) AND started_at < ? AND COALESCE(ended_at, ?) > ?`, to, ...hostIds, to, to, from);
  const cuts = [...new Set([from, to, ...jobs.flatMap((j) => [Number(j.started_at), Number(j.ended_at)]).filter((t) => t > from && t < to)])].sort((a, b) => a - b);
  let free = 0;
  for (let i = 0; i + 1 < cuts.length; i++) {
    const mid = (cuts[i] + cuts[i + 1]) / 2;
    const busy = new Set(jobs.filter((j) => j.started_at <= mid && j.ended_at > mid).map((j) => j.host_id));
    if (busy.size < hostIds.length) free += cuts[i + 1] - cuts[i];
  }
  return free;
}

/** A heavy claim was granted on a host: the job starts (a queued one records how long a host sat free meanwhile). */
export function heavyStarted(agent: Row, hostId: string, projectHostIds: string[]) {
  const queued = get('SELECT * FROM heavy_jobs WHERE agent_id = ? AND started_at IS NULL AND ended_at IS NULL', agent.id);
  if (queued) {
    run('UPDATE heavy_jobs SET host_id = ?, started_at = ?, free_ms = ?, task_id = COALESCE(task_id, ?) WHERE id = ?', hostId, now(), hostFreeMs(projectHostIds, Number(queued.asked_at), now()), agent.task_id ?? null, queued.id);
  } else run('INSERT INTO heavy_jobs (id, project_id, agent_id, task_id, host_id, asked_at, started_at) VALUES (?,?,?,?,?,?,?)', newId('hj'), agent.project_id, agent.id, agent.task_id ?? null, hostId, now(), now());
}

/** A heavy claim ended (released, or its agent stopped). The queue (hosts.ts) grants the slot to the next in line. */
export function heavyEnded(agentId: string, hostId: string) {
  run('UPDATE heavy_jobs SET ended_at = ? WHERE agent_id = ? AND host_id = ? AND started_at IS NOT NULL AND ended_at IS NULL', now(), agentId, hostId);
}

/** An agent stopped or finished: a heavy job it still queued for is dropped. */
export function heavyDropped(agentId: string) {
  run('UPDATE heavy_jobs SET ended_at = ? WHERE agent_id = ? AND started_at IS NULL AND ended_at IS NULL', now(), agentId);
}

// ---------- telemetry ----------

/** A gap this long between an agent's actions while a command runs counts as waiting on it. */
const IDLE_GAP_MS = 20_000;

/**
 * Time a task's commands ran with nothing else in hand: within the stretches when a command of the task was running,
 * the gaps between its agents' other actions (tool calls, results, text) beyond IDLE_GAP_MS.
 */
export function idleWaitMs(taskId: string, end = now()): number {
  const cmds = all('SELECT id, session_agent_id, agent_id, started_at, COALESCE(ended_at, ?) AS ended_at FROM running_commands WHERE task_id = ?', end, taskId);
  if (!cmds.length) return 0;
  // The stretches a command ran, merged.
  const spans: [number, number][] = [];
  for (const c of [...cmds].sort((a, b) => a.started_at - b.started_at)) {
    const lastSpan = spans[spans.length - 1];
    if (lastSpan && c.started_at <= lastSpan[1]) lastSpan[1] = Math.max(lastSpan[1], c.ended_at);
    else spans.push([Number(c.started_at), Number(c.ended_at)]);
  }
  const agents = [...new Set(cmds.flatMap((c) => [c.session_agent_id, c.agent_id]))];
  const own = new Set(cmds.map((c) => c.id));
  let idle = 0;
  for (const [a, b] of spans) {
    const acts: number[] = [];
    for (const e of all(`SELECT ts, kind, data FROM events WHERE agent_id IN (${agents.map(() => '?').join(',')}) AND ts > ? AND ts < ? AND kind IN ('tool', 'tool_result', 'text') ORDER BY ts`, ...agents, a, b)) {
      // The command's own start and end are not other work.
      if (e.kind !== 'text') {
        try {
          if (own.has(JSON.parse(e.data).id)) continue;
        } catch {}
      }
      acts.push(Number(e.ts));
    }
    // Subagents of the session working for the task are work in hand too.
    for (const e of all("SELECT e.ts FROM events e JOIN agents s ON s.id = e.agent_id WHERE s.role_id = 'subagent' AND s.task_id = ? AND e.ts > ? AND e.ts < ? AND e.kind IN ('tool', 'tool_result') ORDER BY e.ts", taskId, a, b)) acts.push(Number(e.ts));
    const points = [a, ...acts.sort((x, y) => x - y), b];
    for (let i = 0; i + 1 < points.length; i++) idle += Math.max(0, points[i + 1] - points[i] - IDLE_GAP_MS);
  }
  return idle;
}

/** Time a host of the project sat free while a heavy job of this task queued. */
export const hostFreeWaitMs = (taskId: string) => Number(get('SELECT COALESCE(SUM(free_ms), 0) AS n FROM heavy_jobs WHERE task_id = ?', taskId)?.n ?? 0);
