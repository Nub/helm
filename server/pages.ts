import type { FastifyInstance, FastifyReply } from 'fastify';
import { all, get } from './db.ts';
import type { Row } from './db.ts';
import { agentView, withFeedback } from './store.ts';
import { QUEUE_ORDER, taskView } from './tasks.ts';

/**
 * Paged lists. The project state (GET /api/projects/:id) carries only what a first screen shows: every open task and
 * agent, anything still waiting on the user, and the newest FIRST_PAGE of each history list (closed tasks, past agents,
 * journal, previews, answered requests), with their totals in `counts` so headers stay right. The rest pages in from
 * the endpoints below, newest first, by a cursor that names the last row shown (its time and id), so a row added or
 * changed while the user pages never shifts or repeats the pages after it. Every page answer has `version`: the newest
 * time in it, for the client's cache.
 */
export const FIRST_PAGE = 30;
const MAX_PAGE = 100;
/** A finished agent's brief and result in a list are cut to this; the whole is GET /api/agents/:id. */
const AGENT_TEXT_CAP = 600;
/** A preview's inline content (markdown, html, chart data) above this is left out of lists; GET /api/previews/:id has it. */
const PREVIEW_CONTENT_CAP = 4000;

const OPEN_TASK = "('planning','waiting','scheduled','active','paused')";
const FINISHED_AGENT = "('done','closed')";

/** "<time>:<id>" of a row, and back. Ids never contain ':' before the last one is split off. */
export const cursorOf = (at: number, id: string | number) => `${at}:${id}`;
export function parseCursor(c: unknown): { at: number; id: string } | null {
  if (typeof c !== 'string') return null;
  const i = c.indexOf(':');
  const at = Number(c.slice(0, i));
  return i > 0 && Number.isFinite(at) ? { at, id: c.slice(i + 1) } : null;
}
const limitOf = (v: unknown, d = FIRST_PAGE) => Math.max(1, Math.min(MAX_PAGE, Math.floor(Number(v)) || d));

/** Rows are fetched one past the limit: the extra one only says there is more. */
function page<T>(rows: Row[], limit: number, map: (r: Row) => T, at: (r: Row) => number) {
  const more = rows.length > limit;
  const shown = rows.slice(0, limit);
  const last = shown[shown.length - 1];
  return { items: shown.map(map), cursor: more && last ? cursorOf(at(last), last.id) : null, version: shown.length ? Math.max(...shown.map(at)) : 0 };
}

// ---------- tasks ----------

/**
 * The state's tasks: every open one, every closed one with a request still open on it or waiting on the user, and the
 * newest FIRST_PAGE closed ones (by last change). In queue order, as listTasks.
 */
export function firstTasks(projectId: string): Row[] {
  const drivers = new Map<string, Row | null>();
  return all(
    `SELECT * FROM tasks WHERE project_id = ? AND kind = 'task' AND (state IN ${OPEN_TASK} OR needs_request_id IS NOT NULL
       OR id IN (SELECT task_id FROM inbox WHERE project_id = ? AND status = 'open' AND task_id IS NOT NULL)
       OR id IN (SELECT id FROM tasks WHERE project_id = ? AND kind = 'task' AND state NOT IN ${OPEN_TASK} ORDER BY updated_at DESC, id DESC LIMIT ?)) ${QUEUE_ORDER}`,
    projectId, projectId, projectId, FIRST_PAGE,
  ).map((t) => taskView(t, drivers));
}

/** Closed (done, dropped, archived) tasks, newest change first, after `before`. */
export function closedTasks(projectId: string, before: { at: number; id: string } | null, limit = FIRST_PAGE) {
  const drivers = new Map<string, Row | null>();
  const rows = all(
    `SELECT * FROM tasks WHERE project_id = ? AND kind = 'task' AND state NOT IN ${OPEN_TASK} ${before ? 'AND (updated_at < ? OR (updated_at = ? AND id < ?))' : ''} ORDER BY updated_at DESC, id DESC LIMIT ?`,
    ...(before ? [projectId, before.at, before.at, before.id, limit + 1] : [projectId, limit + 1]),
  );
  const p = page(rows, limit, (t) => taskView(t, drivers), (t) => t.updated_at);
  return { tasks: p.items, cursor: p.cursor, version: p.version, total: countClosedTasks(projectId) };
}

const countClosedTasks = (projectId: string) => Number(get(`SELECT COUNT(*) AS n FROM tasks WHERE project_id = ? AND kind = 'task' AND state NOT IN ${OPEN_TASK}`, projectId)?.n ?? 0);

// ---------- agents ----------

/** An agent for a list: Helm's own bookkeeping left out, a finished one's long brief and result cut (`cut` set). */
export function slimAgent(a: Row): Row {
  const { knowledge_seen: _k, related_given: _r, ...rest } = a;
  if (!(rest.status === 'done' || rest.status === 'closed')) return rest;
  const long = (s: unknown) => typeof s === 'string' && s.length > AGENT_TEXT_CAP;
  if (!long(rest.task) && !long(rest.last_result)) return rest;
  return { ...rest, task: String(rest.task).slice(0, AGENT_TEXT_CAP), last_result: String(rest.last_result ?? '').slice(0, AGENT_TEXT_CAP), cut: true };
}

/**
 * The state's agents: every one not finished, the newest FIRST_PAGE finished ones (builder subagents apart, as the
 * Agents page lists them), and finished subagents of open tasks (shown on their task). In creation order.
 */
export function firstAgents(projectId: string, structure: any): Row[] {
  return all(
    `SELECT * FROM agents WHERE project_id = ? AND (status NOT IN ${FINISHED_AGENT}
       OR id IN (SELECT id FROM agents WHERE project_id = ? AND status IN ${FINISHED_AGENT} AND role_id != 'subagent' ORDER BY updated_at DESC, id DESC LIMIT ?)
       OR (role_id = 'subagent' AND task_id IN (SELECT id FROM tasks WHERE project_id = ? AND state IN ${OPEN_TASK})))
     ORDER BY created_at`,
    projectId, projectId, FIRST_PAGE, projectId,
  ).map((a) => slimAgent(agentView(a, structure)));
}

/** Finished agents (not subagents), newest change first, after `before`; `q` matches name, brief or result, `task` its task. */
export function pastAgents(projectId: string, opts: { before: { at: number; id: string } | null; limit?: number; q?: string; task?: string }) {
  const limit = opts.limit ?? FIRST_PAGE;
  const where = ['project_id = ?', `status IN ${FINISHED_AGENT}`, "role_id != 'subagent'"];
  const params: unknown[] = [projectId];
  for (const w of (opts.q ?? '').toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8)) {
    where.push("(lower(name) LIKE ? ESCAPE '\\' OR lower(task) LIKE ? ESCAPE '\\' OR lower(last_result) LIKE ? ESCAPE '\\')");
    const like = `%${w.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    params.push(like, like, like);
  }
  if (opts.task) {
    where.push('task_id = ?');
    params.push(opts.task);
  }
  const counted = [...params];
  if (opts.before) {
    where.push('(updated_at < ? OR (updated_at = ? AND id < ?))');
    params.push(opts.before.at, opts.before.at, opts.before.id);
  }
  const structure = JSON.parse(String(get('SELECT structure FROM projects WHERE id = ?', projectId)?.structure ?? '{}'));
  const rows = all(`SELECT * FROM agents WHERE ${where.join(' AND ')} ORDER BY updated_at DESC, id DESC LIMIT ?`, ...params, limit + 1);
  const p = page(rows, limit, (a) => slimAgent(agentView(a, structure)), (a) => a.updated_at);
  const total = Number(get(`SELECT COUNT(*) AS n FROM agents WHERE ${where.slice(0, where.length - (opts.before ? 1 : 0)).join(' AND ')}`, ...counted)?.n ?? 0);
  // The tasks past agents worked on, most agents first: the task filter's options, over all of them.
  const tasks = opts.q || opts.task || opts.before ? undefined : all(`SELECT task_id AS id, COUNT(*) AS count FROM agents WHERE project_id = ? AND status IN ${FINISHED_AGENT} AND role_id != 'subagent' AND task_id IS NOT NULL GROUP BY task_id ORDER BY count DESC`, projectId);
  return { agents: p.items, cursor: p.cursor, version: p.version, total, ...(tasks ? { tasks } : {}) };
}

// ---------- journal ----------

export function journalPage(projectId: string, opts: { before: { at: number; id: string } | null; limit?: number; kind?: string }) {
  const limit = opts.limit ?? FIRST_PAGE;
  const where = ['project_id = ?'];
  const params: unknown[] = [projectId];
  if (opts.kind && opts.kind !== 'all') {
    where.push('kind = ?');
    params.push(opts.kind);
  }
  const counted = [...params];
  if (opts.before) {
    where.push('(ts < ? OR (ts = ? AND id < ?))');
    params.push(opts.before.at, opts.before.at, Number(opts.before.id));
  }
  const rows = all(`SELECT * FROM journal WHERE ${where.join(' AND ')} ORDER BY ts DESC, id DESC LIMIT ?`, ...params, limit + 1);
  const p = page(rows, limit, (j) => j, (j) => j.ts);
  const total = Number(get(`SELECT COUNT(*) AS n FROM journal WHERE ${where.slice(0, where.length - (opts.before ? 1 : 0)).join(' AND ')}`, ...counted)?.n ?? 0);
  return { entries: p.items, cursor: p.cursor, version: p.version, total };
}

// ---------- previews ----------

/** A preview for a list: long inline content left out (`content_cut`), fetched when it is opened. */
export function slimPreview(p: Row): Row {
  return typeof p.content === 'string' && p.content.length > PREVIEW_CONTENT_CAP ? { ...p, content: null, content_cut: true } : p;
}

export function previewsPage(projectId: string, opts: { before: { at: number; id: string } | null; limit?: number; task?: string; agent?: string }) {
  const limit = opts.limit ?? FIRST_PAGE;
  const where = ['project_id = ?'];
  const params: unknown[] = [projectId];
  if (opts.task) {
    where.push('task_id = ?');
    params.push(opts.task);
  }
  if (opts.agent) {
    where.push('agent_id = ?');
    params.push(opts.agent);
  }
  const counted = [...params];
  if (opts.before) {
    where.push('(created_at < ? OR (created_at = ? AND id < ?))');
    params.push(opts.before.at, opts.before.at, opts.before.id);
  }
  const rows = all(`SELECT * FROM previews WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT ?`, ...params, limit + 1);
  const p = page(rows, limit, (r) => slimPreview(withFeedback(r)), (r) => r.created_at);
  const total = Number(get(`SELECT COUNT(*) AS n FROM previews WHERE ${where.slice(0, where.length - (opts.before ? 1 : 0)).join(' AND ')}`, ...counted)?.n ?? 0);
  return { previews: p.items, cursor: p.cursor, version: p.version, total };
}

/** Totals of the lists the state carries only the first page of. */
export function stateCounts(projectId: string) {
  const n = (sql: string) => Number(get(sql, projectId)?.n ?? 0);
  return {
    tasks_closed: countClosedTasks(projectId),
    agents_past: n(`SELECT COUNT(*) AS n FROM agents WHERE project_id = ? AND status IN ${FINISHED_AGENT} AND role_id != 'subagent'`),
    journal: n('SELECT COUNT(*) AS n FROM journal WHERE project_id = ?'),
    previews: n('SELECT COUNT(*) AS n FROM previews WHERE project_id = ?'),
  };
}

// ---------- routes ----------

export function registerPageApi(app: FastifyInstance, bad: (reply: FastifyReply, msg: string, code?: number) => unknown) {
  const project = (req: any) => String(req.params.id);
  const exists = (id: string) => !!get('SELECT 1 AS x FROM projects WHERE id = ?', id);
  app.get('/api/projects/:id/tasks/closed', async (req, reply) => {
    const id = project(req);
    if (!exists(id)) return bad(reply, 'No such project', 404);
    const q = req.query as Record<string, string>;
    return closedTasks(id, parseCursor(q.before), limitOf(q.limit));
  });
  app.get('/api/projects/:id/agents/past', async (req, reply) => {
    const id = project(req);
    if (!exists(id)) return bad(reply, 'No such project', 404);
    const q = req.query as Record<string, string>;
    return pastAgents(id, { before: parseCursor(q.before), limit: limitOf(q.limit), q: q.q, task: q.task });
  });
  app.get('/api/projects/:id/journal', async (req, reply) => {
    const id = project(req);
    if (!exists(id)) return bad(reply, 'No such project', 404);
    const q = req.query as Record<string, string>;
    return journalPage(id, { before: parseCursor(q.before), limit: limitOf(q.limit), kind: q.kind });
  });
  app.get('/api/projects/:id/previews', async (req, reply) => {
    const id = project(req);
    if (!exists(id)) return bad(reply, 'No such project', 404);
    const q = req.query as Record<string, string>;
    return previewsPage(id, { before: parseCursor(q.before), limit: limitOf(q.limit), task: q.task, agent: q.agent });
  });
  app.get('/api/previews/:id', async (req, reply) => {
    const p = get('SELECT * FROM previews WHERE id = ?', String((req.params as any).id));
    return p ? { preview: withFeedback(p) } : bad(reply, 'No such preview', 404);
  });
}

/** The first pages the project state carries (server/api.ts projectStateView), with the totals. */
export function firstLists(projectId: string, structure: any) {
  return {
    agents: firstAgents(projectId, structure),
    previews: all('SELECT * FROM previews WHERE project_id = ? ORDER BY created_at DESC, id DESC LIMIT ?', projectId, FIRST_PAGE).map((p) => slimPreview(withFeedback(p))),
    journal: all('SELECT * FROM journal WHERE project_id = ? ORDER BY ts DESC, id DESC LIMIT ?', projectId, FIRST_PAGE),
    tasks: firstTasks(projectId),
    counts: stateCounts(projectId),
    cursors: stateCursors(projectId),
  };
}

/**
 * Where each list in the state continues: the cursor of its FIRST_PAGE-th row, or null when the state holds it all.
 * The client asks the list's endpoint with before=<cursor> for the next page.
 */
export function stateCursors(projectId: string) {
  const at = (sql: string) => {
    const r = get(`${sql} LIMIT 1 OFFSET ?`, projectId, FIRST_PAGE);
    return r ? cursorOf(r.at, r.id) : null;
  };
  // The row after the first page exists: the cursor is the last row of the page, one before it.
  const last = (sql: string) => {
    if (!at(sql)) return null;
    const r = get(`${sql} LIMIT 1 OFFSET ?`, projectId, FIRST_PAGE - 1);
    return r ? cursorOf(r.at, r.id) : null;
  };
  return {
    tasks_closed: last(`SELECT updated_at AS at, id FROM tasks WHERE project_id = ? AND kind = 'task' AND state NOT IN ${OPEN_TASK} ORDER BY updated_at DESC, id DESC`),
    agents_past: last(`SELECT updated_at AS at, id FROM agents WHERE project_id = ? AND status IN ${FINISHED_AGENT} AND role_id != 'subagent' ORDER BY updated_at DESC, id DESC`),
    journal: last('SELECT ts AS at, id FROM journal WHERE project_id = ? ORDER BY ts DESC, id DESC'),
    previews: last('SELECT created_at AS at, id FROM previews WHERE project_id = ? ORDER BY created_at DESC, id DESC'),
  };
}
