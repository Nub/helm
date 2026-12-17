import { all, get, now, run, tx } from './db.ts';
import type { Row } from './db.ts';
import { getProject, touchProject } from './store.ts';
import { addTaskMessage, createTask, getTask, taskRef } from './tasks.ts';
import type { Author } from './tasks.ts';
import { rootAgent, sendToAgent } from './agents.ts';
import { HOST_COORD_REFUSAL, hostCoordination } from './hostcoord.ts';

/**
 * Directors talking across projects (message_project). A conversation is a pair of discussions, one in each project,
 * linked through `project_threads` (one row per side). A message is posted in the sender's side and delivered to the
 * peer's side, which is created on first delivery, titled with the subject and marked "From <sender>"; the peer's
 * director is woken with it in a <project-message> tag. Replies go back the same way into the same pair.
 *
 * A message asking the other project to do work (create, change or schedule a task, or change its code) is a work
 * request (work: true). It goes straight through like any message, with no request to the user, marked work="request"
 * so the peer's director knows it may plan it there its own way. A plain message stays information: work cannot start
 * from it. A director never creates tasks or starts agents in another project. The user sees the threads as quiet
 * lines on Home (crossLines), never in Needs you.
 */

const HELM: Author = { author: 'system', name: 'Helm' };
/** How a message from another project's director shows in a thread: its own author kind, never the local director. */
const fromPeer = (project: Row): Author => ({ author: 'project', name: `${project.name} director` });

/** A project by id or name (case-insensitive), not archived. */
export function resolveProject(ref: string): Row | undefined {
  const r = ref.trim().replace(/^\[\[|\]\]$/g, '');
  return get('SELECT * FROM projects WHERE archived = 0 AND (id = ? OR lower(name) = lower(?)) ORDER BY id = ? DESC LIMIT 1', r, r, r);
}

/** This side's pairing row, if the discussion is a cross-project thread. */
export const threadRow = (taskId: string): Row | undefined => get('SELECT * FROM project_threads WHERE task_id = ?', taskId);

/** For views: who the thread is with, which way it started, and whether a reply is unread. */
export function peerView(taskId: string): { project_id: string; name: string; from: boolean; unread: boolean } | null {
  const r = threadRow(taskId);
  if (!r) return null;
  return {
    project_id: r.peer_project_id,
    name: String(getProject(r.peer_project_id)?.name ?? 'another project'),
    from: !r.started_here,
    unread: !!r.last_in_at && r.last_in_at > (r.seen_at ?? 0),
  };
}

/** How long a cross-project thread stays on Home after its last message, once its replies are read. */
export const CROSS_LINE_MS = 2 * 24 * 3600_000;

export type CrossLine = { id: string; title: string; peer: string; kind: 'sent' | 'asks' | 'replied'; unread: boolean; at: number };

/**
 * Home's quiet lines for cross-project threads: each thread with an unread message from the peer, or any message in
 * the last CROSS_LINE_MS. kind is who spoke last: this project (sent), or the peer, on a thread it started (asks) or
 * this project started (replied).
 */
export function crossLines(projectId: string, at = now()): CrossLine[] {
  return all(
    `SELECT t.id, t.title, p.name AS peer, r.started_here, r.last_in_at, r.seen_at, m.author, m.created_at AS at
     FROM project_threads r JOIN tasks t ON t.id = r.task_id LEFT JOIN projects p ON p.id = r.peer_project_id
     JOIN task_messages m ON m.id = (SELECT MAX(id) FROM task_messages WHERE task_id = r.task_id AND author IN ('project', 'director'))
     WHERE r.project_id = ? AND t.state != 'archived'
       AND (m.created_at > ? OR (r.last_in_at IS NOT NULL AND r.last_in_at > COALESCE(r.seen_at, 0)))
     ORDER BY m.created_at DESC LIMIT 5`,
    projectId, at - CROSS_LINE_MS,
  ).map((r) => ({
    id: String(r.id),
    title: String(r.title),
    peer: String(r.peer ?? 'another project'),
    kind: r.author !== 'project' ? 'sent' : r.started_here ? 'replied' : 'asks',
    unread: !!r.last_in_at && r.last_in_at > (r.seen_at ?? 0),
    at: Number(r.at),
  }));
}

/** The user opened the thread: its replies are read. Returns whether anything changed. */
export function markSeen(taskId: string): boolean {
  const r = threadRow(taskId);
  if (!r || !r.last_in_at || r.last_in_at <= (r.seen_at ?? 0)) return false;
  run('UPDATE project_threads SET seen_at = ? WHERE task_id = ?', now(), taskId);
  touchProject(r.project_id);
  return true;
}

/** Open the side again if it was closed or went quiet: a new message is new activity. */
function reopen(t: Row) {
  if (t.kind === 'discussion' && t.state !== 'open') run("UPDATE tasks SET state = 'open', stale_at = NULL WHERE id = ?", t.id);
}

/** The sender's side for a message: the thread replied to, else an open one with the same peer and subject, else a new one. */
function ownSide(from: Row, to: Row, subject: string, replyTo: string | undefined, by: Author): Row | { error: string } {
  if (replyTo) {
    const t = getTask(replyTo.replace(/^\[\[|\]\]$/g, ''));
    const r = t ? threadRow(t.id) : undefined;
    if (!t || t.project_id !== from.id || !r) return { error: `${replyTo} is not a cross-project thread of this project.` };
    if (r.peer_project_id !== to.id) return { error: `${taskRef(t)} is a thread with ${getProject(r.peer_project_id)?.name}, not ${to.name}.` };
    return t;
  }
  const found = get(
    "SELECT t.* FROM project_threads r JOIN tasks t ON t.id = r.task_id WHERE r.project_id = ? AND r.peer_project_id = ? AND t.kind = 'discussion' AND t.state != 'archived' AND lower(t.title) = lower(?) ORDER BY r.created_at DESC LIMIT 1",
    from.id, to.id, subject,
  );
  if (found) return found;
  return tx(() => {
    const t = createTask(from.id, { title: subject, state: 'open', origin: 'director', kind: 'discussion', status_summary: `With ${to.name}` }, by);
    run('INSERT INTO project_threads (task_id, project_id, peer_project_id, started_here, created_at) VALUES (?,?,?,1,?)', t.id, from.id, to.id, now());
    // Not a discussion: shown on the timeline (↗) and under From other projects, never in the Discussions list.
    run("UPDATE tasks SET system_thread = 'peer' WHERE id = ?", t.id);
    return t;
  });
}

/** The peer's side of a thread, created on first delivery and linked both ways. */
function peerSide(own: Row, from: Row, to: Row): Row {
  const r = threadRow(own.id)!;
  const existing = r.peer_task_id ? getTask(r.peer_task_id) : undefined;
  if (existing) return existing;
  return tx(() => {
    const t = createTask(to.id, { title: own.title, state: 'open', origin: 'director', kind: 'discussion', status_summary: `From ${from.name}` }, HELM);
    run('INSERT INTO project_threads (task_id, project_id, peer_project_id, peer_task_id, started_here, created_at) VALUES (?,?,?,?,0,?)', t.id, to.id, from.id, own.id, now());
    run('UPDATE project_threads SET peer_task_id = ? WHERE task_id = ?', t.id, own.id);
    run("UPDATE tasks SET system_thread = 'peer' WHERE id = ?", t.id);
    return t;
  });
}

/** Post a message in the peer's side and wake its director. Returns the peer's side. */
async function deliver(own: Row, from: Row, to: Row, body: string, work: boolean): Promise<Row> {
  const side = peerSide(own, from, to);
  reopen(side);
  addTaskMessage(side, fromPeer(from), body);
  run('UPDATE project_threads SET last_in_at = ? WHERE task_id = ?', now(), side.id);
  touchProject(to.id);
  const title = String(side.title).replace(/"/g, "'");
  const tag = `<project-message discussion="${side.id}" title="${title}" from="${String(from.name).replace(/"/g, "'")}"${work ? ' work="request"' : ''}>`;
  const how = work
    ? `A work request from ${from.name}. Plan it in this project your own way if it fits your Spec and plan (create_task here as usual), and answer ${from.name} with message_project reply_to "${side.id}".`
    : `Answer with message_project (project "${from.name}", reply_to "${side.id}"); task_post there only notes it for the user here. Asking ${from.name} to do work needs work: true.`;
  await sendToAgent(rootAgent(to).id, `${tag}\n${body}\n\n(${how})\n</project-message>`, { kind: 'agent', name: `${from.name} director` }, [], false);
  return side;
}

const withLinks = (message: string, links?: string[]) => (links?.length ? `${message.trim()}\n\nLinks:\n${links.map((l) => `- ${l}`).join('\n')}` : message.trim());

/** message_project: talk to another project's director, or ask it for work. Both go straight through. */
export async function messageProject(
  agent: Row,
  input: { project: string; subject: string; message: string; links?: string[]; reply_to?: string; work?: boolean; why?: string },
): Promise<{ text: string; error?: boolean }> {
  const from = getProject(agent.project_id);
  if (!from) return { text: 'No project.', error: true };
  const to = resolveProject(input.project);
  if (!to) {
    const names = all('SELECT name FROM projects WHERE archived = 0 AND id != ? ORDER BY position, created_at', from.id).map((p) => p.name).join(', ');
    return { text: `No project "${input.project}". Projects: ${names || 'none'}.`, error: true };
  }
  if (to.id === from.id) return { text: 'That is this project: use task_post or a discussion here.', error: true };
  const coord = hostCoordination(`${input.subject}\n${input.message}`, all('SELECT name FROM hosts').map((h) => String(h.name)));
  if (coord) {
    console.log(`[hostcoord] refused message_project from ${from.name} to ${to.name}: "${coord.replace(/\s+/g, ' ').slice(0, 80)}"`);
    return { text: HOST_COORD_REFUSAL, error: true };
  }
  const by: Author = { author: 'director', name: agent.name, id: agent.id };
  const own = ownSide(from, to, input.subject.trim(), input.reply_to, by);
  if ('error' in own) return { text: own.error, error: true };
  reopen(own);
  const why = input.work && input.why?.trim() ? `\n\n**Why:** ${input.why.trim()}` : '';
  const body = withLinks(input.message, input.links) + why;
  addTaskMessage(own, by, input.work ? `Work request to ${to.name}:\n\n${body}` : body);
  const side = await deliver(own, from, to, body, !!input.work);
  return { text: `Sent${input.work ? ' as a work request' : ''} to ${to.name}'s director (their thread ${side.id}); its replies arrive in ${taskRef(own)}.` };
}

/** Why a director's create_task naming another project is refused, or null. */
export function crossProjectTaskRefusal(projectId: string, named: string | undefined): string | null {
  if (!named?.trim()) return null;
  const p = resolveProject(named);
  if (p && p.id === projectId) return null;
  return `create_task makes tasks in this project only. To ask ${p ? p.name : `"${named}"`} for work, send a work request: message_project with work: true; its director plans it there. Nothing was created.`;
}

/**
 * Work from another project starts only from a work request. In a director's turn started by another project's plain
 * message (a <project-message> without a work attribute), making or scheduling work is refused: returns why, or null.
 * A turn that also carries a work request (work="request", or "allowed" from before requests went straight through)
 * may plan it.
 */
export function unapprovedWorkRefusal(agentId: string): string | null {
  const last = get("SELECT MAX(id) AS id FROM events WHERE agent_id = ? AND kind = 'result'", agentId)?.id ?? 0;
  let from: string | null = null;
  for (const e of all("SELECT data FROM events WHERE agent_id = ? AND kind = 'inbound' AND id > ? ORDER BY id", agentId, last)) {
    const head = /^<project-message\b([^>]*)>/.exec(String(JSON.parse(e.data || '{}').text ?? ''))?.[1];
    if (head === undefined) continue;
    if (/\bwork="(request|allowed)"/.test(head)) return null;
    from ??= /\bfrom="([^"]*)"/.exec(head)?.[1] ?? 'another project';
  }
  return from
    ? `This came from ${from} as a plain message, which is information only: reply asking them to send it as a work request (work: true). Nothing was changed.`
    : null;
}
