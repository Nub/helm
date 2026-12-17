import { all, get, newId, now, run, tx } from './db.ts';
import type { Row } from './db.ts';

/**
 * The request lifecycle, and the only code that writes `inbox` rows (a test fails on a write anywhere else:
 * server/reqstate.test.ts). Everything that files, shows, answers, withdraws, settles or re-homes a request comes here,
 * in the runner and in the web service alike, so the rules hold the same everywhere.
 *
 *   filed ─► held ──(the turn ends, or 3 quiet minutes)──► open ──► answered | dismissed | withdrawn
 *       └──────────────────────────────────────────────────► open
 *       └─► director / check (a permission request triage hands on) ──► open, or answered | dismissed
 *
 * A held request is not shown yet: withdrawing it deletes it, as if never filed. A shown (open) request never changes
 * its question; it only ends. The one exception is an agent's error entry (agenterrors.ts), which a new error in the
 * same streak reopens rather than filing a second one.
 *
 * Every status change is one conditional UPDATE on the status it was read in, so two answers racing (the user, the
 * director, a task action, a timer) cannot both win: the second finds the row moved and is told so. Leaving a pending
 * status also clears the task's needs_from_user tied to it, in the same transaction.
 */

export type RequestStatus = 'held' | 'open' | 'director' | 'check' | 'answered' | 'dismissed' | 'withdrawn';

/** Waiting on someone: the user (open), the director or the independent check (permission triage). */
export const PENDING: readonly RequestStatus[] = ['open', 'director', 'check'];
/** Ended: kept as the record of what was asked and how it was settled. */
export const FINAL: readonly RequestStatus[] = ['answered', 'dismissed', 'withdrawn'];

/** The allowed status changes: from → to. Anything else is refused. */
export const TRANSITIONS: Readonly<Record<RequestStatus, readonly RequestStatus[]>> = {
  held: ['open'],
  open: ['answered', 'dismissed', 'withdrawn'],
  director: ['open', 'check', 'answered', 'dismissed'],
  check: ['open', 'director', 'answered', 'dismissed'],
  answered: [],
  dismissed: [],
  withdrawn: [],
};

/** Kinds whose entry a later event refreshes or reopens (to open) instead of filing a new one: an agent's error streak. */
const REOPENS: Record<string, readonly RequestStatus[]> = { agent_error: ['open', ...FINAL] };

/** Statuses a request may be filed in. answered: only a record of a decision made at once (triage recordAuto). */
const FILED_AS: readonly RequestStatus[] = ['held', 'open', 'director', 'check', 'answered'];

export function canMove(from: RequestStatus, to: RequestStatus, kind = ''): boolean {
  return TRANSITIONS[from]?.includes(to) || (to === 'open' && !!REOPENS[kind]?.includes(from));
}

const SQL_LIST = (xs: readonly string[]) => `(${xs.map((x) => `'${x}'`).join(', ')})`;
/** SQL list of the pending statuses, for queries elsewhere. */
export const PENDING_SQL = SQL_LIST(PENDING);

export type RequestRow = {
  projectId: string;
  agentId: string | null;
  kind: string;
  title: string;
  body: string;
  options?: unknown[];
  payload?: Record<string, unknown>;
  importance: number;
  blocking: boolean;
  taskId: string | null;
  status: RequestStatus;
  /** A record filed already decided (status answered). */
  answer?: string;
  decidedBy?: string | null;
  decisionReason?: string;
};

/** File a request row. Returns its id. */
export function insertRequest(r: RequestRow): string {
  if (!FILED_AS.includes(r.status)) throw new Error(`A request cannot be filed as ${r.status}.`);
  const id = newId('in');
  const t = now();
  run(
    `INSERT INTO inbox (id, project_id, agent_id, kind, title, body, options, payload, importance, blocking, status, answer, created_at, answered_at, task_id, decided_by, decision_reason)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, r.projectId, r.agentId, r.kind, r.title, r.body, JSON.stringify(r.options ?? []), JSON.stringify(r.payload ?? {}), r.importance, r.blocking ? 1 : 0,
    r.status, r.answer ?? '', t, r.status === 'answered' ? t : null, r.taskId, r.decidedBy ?? null, r.decisionReason ?? '',
  );
  return id;
}

export type MoveFields = { answer?: string; decidedBy?: string | null; decisionReason?: string; payload?: Record<string, unknown>; title?: string; body?: string };

/**
 * Move a request to `to`, if the transition table allows it from the status it is in (and it is in one of `from`,
 * when given). One conditional UPDATE: a request that moved meanwhile is left alone. Returns whether it moved.
 */
export function moveRequest(id: string, to: RequestStatus, fields: MoveFields = {}, opts: { from?: readonly RequestStatus[] } = {}): boolean {
  return tx(() => {
    const r = get('SELECT status, kind FROM inbox WHERE id = ?', id);
    if (!r) return false;
    const from = r.status as RequestStatus;
    if (opts.from && !opts.from.includes(from)) return false;
    if (!canMove(from, to, r.kind)) return false;
    const set: string[] = ['status = ?'];
    const args: unknown[] = [to];
    const t = now();
    if (FINAL.includes(to)) set.push('answered_at = ?'), args.push(t);
    if (from === 'held') set.push('created_at = ?'), args.push(t); // its time is when it was shown
    if (FINAL.includes(from)) set.push("answer = ''", 'answered_at = NULL'); // reopened
    if (fields.answer !== undefined) set.push('answer = ?'), args.push(fields.answer);
    if (fields.decidedBy !== undefined) set.push('decided_by = ?'), args.push(fields.decidedBy);
    if (fields.decisionReason !== undefined) set.push('decision_reason = ?'), args.push(fields.decisionReason);
    if (fields.payload !== undefined) set.push('payload = ?'), args.push(JSON.stringify(fields.payload));
    if (fields.title !== undefined) set.push('title = ?'), args.push(fields.title);
    if (fields.body !== undefined) set.push('body = ?'), args.push(fields.body);
    const res = run(`UPDATE inbox SET ${set.join(', ')} WHERE id = ? AND status = ?`, ...args, id, from);
    if (!Number(res.changes)) return false;
    if (FINAL.includes(to)) needsAnswered(id);
    return true;
  });
}

/** Move many: each by the rules of moveRequest. Returns the ids that moved. */
export function moveRequests(ids: string[], to: RequestStatus, fields: MoveFields = {}, opts: { from?: readonly RequestStatus[] } = {}): string[] {
  return tx(() => ids.filter((id) => moveRequest(id, to, fields, opts)));
}

/** Pending requests of an agent (optionally of some kinds), for the bulk moves (agent closed, Helm restarted). */
export function pendingOf(where: { agentId?: string; kinds?: string[] }): string[] {
  const cond = [`status IN ${PENDING_SQL}`];
  const args: unknown[] = [];
  if (where.agentId) cond.push('agent_id = ?'), args.push(where.agentId);
  if (where.kinds) cond.push(`kind IN ${SQL_LIST(where.kinds)}`);
  return all(`SELECT id FROM inbox WHERE ${cond.join(' AND ')} ORDER BY created_at`, ...args).map((r) => String(r.id));
}

/**
 * Change what is not the request's state: its home (task_id: giving it one, a merge, an alias), or the payload of one
 * still pending (a Spec card carried over, a permission's triage note). The question a shown request asks never changes.
 */
export function editRequest(id: string, fields: { taskId?: string; payload?: Record<string, unknown> }) {
  if (fields.taskId !== undefined) run('UPDATE inbox SET task_id = ? WHERE id = ?', fields.taskId, id);
  if (fields.payload !== undefined) run(`UPDATE inbox SET payload = ? WHERE id = ? AND status IN ('held', ${PENDING_SQL.slice(1)}`, JSON.stringify(fields.payload), id);
}

/** A merged task's requests still waiting go to the task it was merged into. Returns how many. */
export function rehomeRequests(fromTask: string, toTask: string): number {
  return Number(run(`UPDATE inbox SET task_id = ? WHERE task_id = ? AND status IN ('held', ${PENDING_SQL.slice(1)}`, toTask, fromTask).changes);
}

/** Drop a held request, as if never filed (withdrawn before it was shown). Returns whether it was held. */
export function dropHeld(id: string): boolean {
  return Number(run("DELETE FROM inbox WHERE id = ? AND status = 'held'", id).changes) > 0;
}

/** An agent filed, replaced or withdrew a held request: its quiet spell starts again (requests.ts releaseQuiet). */
export function touchHeld(agentId: string) {
  run("UPDATE inbox SET created_at = ? WHERE agent_id = ? AND status = 'held'", now(), agentId);
}

/** Drop the record of automatic allows older than `before` (triage.ts pruneAutoDecisions). */
export function pruneAuto(before: number): number {
  return Number(run("DELETE FROM inbox WHERE decided_by = 'auto' AND created_at < ?", before).changes);
}

/** A request ended: the task whose need it carried (update_task needs_from_user) no longer has it. */
export function needsAnswered(requestId: string) {
  run('UPDATE tasks SET needs_from_user = NULL, needs_request_id = NULL WHERE needs_request_id = ?', requestId);
}

// ---------- a task's state settles the requests it makes moot ----------

const TASK_ACTS = ['approve_task', 'start_task', 'resume_task'];

/** Why a task-action request (Approve, Start, Resume) is moot with its task in `state`, or null. */
export function mootTaskAct(kind: string, state: string | undefined): string | null {
  if (state === undefined) return 'its task is gone';
  if (kind === 'approve_task' && state !== 'planning') return 'already approved';
  if (kind === 'start_task' && ['active', 'done', 'dropped'].includes(state)) return 'already started';
  if (kind === 'resume_task' && state !== 'paused') return 'already resumed';
  return null;
}

const DONE_BY: Record<string, string> = { approve_task: 'Approved', start_task: 'Started', resume_task: 'Resumed' };

/**
 * A task changed state (tasks.ts setTaskState, in its transaction): the requests that asked for that change are
 * settled with it. A request whose Approve, Start or Resume is now done ends as answered when the user did it (on the
 * task, not on the card), else as withdrawn; one not shown yet is dropped. A dropped task's questions and to-dos are
 * withdrawn. Returns the ids settled.
 */
export function settleForTaskState(taskId: string, from: string, state: string, byUser: boolean, byName: string, except?: string): string[] {
  const out: string[] = [];
  const rows = all(
    `SELECT id, status, kind, task_id, payload FROM inbox WHERE status IN ('held', 'open') AND kind IN ('question', 'action') AND (task_id = ? OR payload LIKE ?)`,
    taskId, `%${taskId}%`,
  );
  for (const r of rows) {
    let act: Row | undefined;
    try {
      act = JSON.parse(r.payload || '{}').act;
    } catch {}
    // Settled by the change that did what it asks (Approve: out of Planning), not by a later one: the request being
    // answered on its card (except) may still be settling when Helm moves the task on (a builder starts it).
    const moot = act && TASK_ACTS.includes(act.kind) && act.target === taskId && !mootTaskAct(act.kind, from) ? mootTaskAct(act.kind, state) : null;
    const dropped = state === 'dropped' && r.task_id === taskId;
    if ((!moot && !dropped) || r.id === except) continue;
    if (r.status === 'held') {
      if (dropHeld(r.id)) out.push(r.id);
      continue;
    }
    const moved = moot && byUser
      ? moveRequest(r.id, 'answered', { answer: `${DONE_BY[act!.kind]} on the task` })
      : moveRequest(r.id, 'withdrawn', { answer: dropped ? `${byName} dropped the task.` : `No longer needed: ${moot} (${byName}).` });
    if (moved) out.push(r.id);
  }
  return out;
}

// ---------- where open requests are shown ----------

/** The task a request's task_id leads to: itself, or the task it was merged into (merge.ts), followed to the end. */
export function homeIdOf(taskId: string | null): string | null {
  let id = taskId;
  for (let i = 0; id && i < 8; i++) {
    const next = get('SELECT merged_into FROM tasks WHERE id = ?', id)?.merged_into;
    if (!next) break;
    id = String(next);
  }
  return id;
}

/**
 * Every request open on the user, with its home: the task, discussion or holder whose page shows it (a merged task's
 * requests follow it to the kept task), most urgent first. The one query the global Home (api.ts /api/inbox, /api/needs),
 * the project's views, each task and discussion page (requests.ts openRequests) and the timeline (timeline.ts) read,
 * so none can list a request another misses (server/requests.test.ts). Archived projects are left out.
 * home_id is null only for a request with no home at all (requests.ts homeRequests gives one at startup).
 */
export function openRequestRows(where: { projectId?: string; homeId?: string } = {}): Row[] {
  const rows = all(
    `SELECT inbox.*, projects.name AS project_name, agents.name AS agent_name FROM inbox JOIN projects ON projects.id = inbox.project_id LEFT JOIN agents ON agents.id = inbox.agent_id
     WHERE inbox.status = 'open' AND projects.archived = 0 ${where.projectId ? 'AND inbox.project_id = ?' : ''}
       ${where.homeId ? 'AND (inbox.task_id = ? OR inbox.task_id IN (SELECT id FROM tasks WHERE merged_into = ?))' : ''}
     ORDER BY inbox.blocking DESC, inbox.importance DESC, inbox.created_at`,
    ...(where.projectId ? [where.projectId] : []),
    ...(where.homeId ? [where.homeId, where.homeId] : []),
  );
  const out: Row[] = [];
  for (const r of rows) {
    const home = homeIdOf(r.task_id);
    const exists = home ? get('SELECT id FROM tasks WHERE id = ?', home) : undefined;
    const row = { ...r, home_id: exists ? home : null };
    if (!where.homeId || row.home_id === where.homeId) out.push(row);
  }
  return out;
}
