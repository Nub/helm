import { all, db, get, now, run } from './db.ts';
import type { Row } from './db.ts';
import { touchProject } from './store.ts';
import { getChoice } from './settings.ts';
import { openRequestRows } from './reqstate.ts';
import { dateTimeText } from './clock.ts';

/**
 * Nothing is lost when a session's context is summarised (Claude Code compacts it when it fills).
 *
 * - Before: when a turn ends with the context past SAVE_AT of its window, the agent is given one short turn to save
 *   what must survive (saveNote): durable facts to the Knowledge page, decisions to the journal, open threads to its
 *   task's status summary; the director also files what the user asked for that is not yet in a task. The SDK's
 *   PreCompact hook cannot hold a turn of its own (it runs inside the summarising step), so the turn comes ahead of
 *   it; the hook records whether it did (`saved_first`).
 * - After: the SDK's compact_boundary message is recorded (context_summaries: when, context before and after) and the
 *   agent is told in two lines what was saved and that its earlier history is searchable (find kind history, mine).
 * - The usage page lists the summaries (summariesView).
 */

db.exec(`CREATE TABLE IF NOT EXISTS context_summaries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  task_id TEXT,
  at INTEGER NOT NULL,
  trigger TEXT NOT NULL,
  pre_tokens INTEGER,
  post_tokens INTEGER,
  saved_first INTEGER NOT NULL DEFAULT 0,
  saved TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS context_summaries_project ON context_summaries(project_id, at);`);

/** The share of the context window past which a turn's end asks for the save. */
export const SAVE_AT = 0.8;

/**
 * The window past which the director's session ends and a fresh one starts (setting director_context; at least 100k),
 * or null for the model's whole window (then the backstop is DIRECTOR_MODEL_SHARE of it). Every turn re-reads the whole
 * context, so a long-lived director at ~1M tokens spent most of its tokens re-reading. A director is never summarised
 * (auto-compact is off for it, runtime.ts): its note, the open requests, its work in flight and the user's last
 * messages start the fresh session (freshDirectorParts).
 */
export const DIRECTOR_MODEL_SHARE = 0.9;
export function directorWindow(projectId: string): number | null {
  const v = Number(getChoice(projectId, 'director_context'));
  return Number.isFinite(v) && v > 0 ? Math.max(100_000, v) : null;
}

/** The context a main-thread API call used: input, cache reads and writes (what the window holds). */
export function contextOf(usage: { input_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } | undefined): number {
  if (!usage) return 0;
  return (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
}

/** Whether a turn that ended with `context` of `window` should be followed by the save turn. */
export const shouldAskSave = (context: number, window: number, askedAt: number | null | undefined) => !askedAt && window > 0 && context >= SAVE_AT * window;

/** The save turn's message. */
export function saveNote(agent: Row, context: number, window: number): string {
  const pct = Math.round((context / window) * 100);
  // A director is not summarised: past its window Helm continues it in a fresh session.
  if (!agent.parent_id) {
    return [
      `<helm-note kind="context">Your context is ${pct}% full; past ${k(window)} Helm continues you in a fresh session, given your note, the open requests, your work in flight and the user's last messages. Take one short turn now:`,
      `- durable facts about the project: note_knowledge; decisions made and why: log_journal;`,
      `- anything the user asked for that is not yet in a task or discussion: file it now;`,
      `- then call fresh_context with a note for the fresh session (where things stand, what is decided, what is next, what you wait on). Without one, Helm writes it from your worklist.</helm-note>`,
    ].join('\n');
  }
  const lines = [
    `<helm-note kind="context">Your context is ${pct}% full; Claude will soon summarise it, and detail not saved elsewhere goes from your session. Take one short turn now to save what must survive, then carry on:`,
    `- durable facts about the project (commands, where things live, pitfalls): note_knowledge;`,
    `- decisions made and why: log_journal;`,
    agent.task_id ? `- where your task stands and its open threads: set your task's status (report_status, and the task's summary if you can).` : `- open threads: in the task or discussion they belong to.`,
  ];
  if (!agent.parent_id) lines.push(`- anything the user asked for that is not yet in a task or discussion: file it now.`);
  lines.push(`Keep it short: only what you would need after the summary. Your full history stays searchable (find kind history, mine: true).</helm-note>`);
  return lines.join('\n');
}

/** What an agent saved since `since`: knowledge notes, journal entries, status summaries, tasks and discussions filed. */
export function savedSince(agent: Row, since: number): { knowledge: number; journal: number; summaries: number; tasks: number } {
  const n = (sql: string, ...p: unknown[]) => Number(get(sql, ...p)?.n ?? 0);
  return {
    knowledge: n('SELECT COUNT(*) AS n FROM knowledge_notes WHERE updated_agent = ? AND updated_at >= ?', agent.id, since),
    journal: n('SELECT COUNT(*) AS n FROM journal WHERE agent_id = ? AND ts >= ?', agent.id, since),
    summaries: n("SELECT COUNT(*) AS n FROM task_messages WHERE kind = 'summary' AND author_name = ? AND created_at >= ?", agent.name, since),
    tasks: agent.parent_id ? 0 : n("SELECT COUNT(*) AS n FROM tasks WHERE project_id = ? AND origin = 'director' AND created_at >= ?", agent.project_id, since),
  };
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * A summary happened (compact_boundary): record it with what was saved since the save turn was asked for (or in the
 * last hour, when it came before the agent was asked), and return the two-line note for the agent.
 */
export function recordSummary(agent: Row, meta: { trigger?: string; pre_tokens?: number; post_tokens?: number }, askedAt: number | null): string {
  const since = askedAt ?? now() - 3600_000;
  const saved = savedSince(agent, since);
  run(
    'INSERT INTO context_summaries (project_id, agent_id, task_id, at, trigger, pre_tokens, post_tokens, saved_first, saved) VALUES (?,?,?,?,?,?,?,?,?)',
    agent.project_id, agent.id, agent.task_id ?? null, now(), meta.trigger ?? 'auto', meta.pre_tokens ?? null, meta.post_tokens ?? null, askedAt ? 1 : 0, JSON.stringify(saved),
  );
  touchProject(agent.project_id);
  const parts = [saved.knowledge && plural(saved.knowledge, 'knowledge note'), saved.journal && plural(saved.journal, 'journal entry', 'journal entries'), saved.summaries && plural(saved.summaries, 'status summary', 'status summaries'), saved.tasks && plural(saved.tasks, 'task')].filter(Boolean);
  const k = (n?: number) => (n ? `${Math.round(n / 1000)}k` : '?');
  return (
    `<helm-note kind="context">Your context was just summarised (${k(meta.pre_tokens)} → ${k(meta.post_tokens)} tokens). Saved before it: ${parts.length ? parts.join(', ') : 'nothing'}.\n` +
    `Your earlier history is searchable: find with kind history and mine: true brings back any message, tool call or result the summary dropped.</helm-note>`
  );
}

/** The usage lines' list (the Helm page): context summaries, newest first, across projects or of one. */
export function summariesView(projectId: string | null, limit = 10): Row[] {
  return all(
    `SELECT s.id, s.project_id, p.name AS project_name, s.agent_id, a.name AS agent_name, s.task_id, s.at, s.trigger, s.pre_tokens, s.post_tokens, s.saved_first, s.saved
       FROM context_summaries s LEFT JOIN agents a ON a.id = s.agent_id LEFT JOIN projects p ON p.id = s.project_id
      ${projectId ? 'WHERE s.project_id = ?' : ''} ORDER BY s.at DESC LIMIT ?`,
    ...(projectId ? [projectId] : []), limit,
  ).map((r) => ({ ...r, saved: JSON.parse(r.saved || '{}') }));
}

/**
 * A builder's window (setting builder_context): past it, the builder saves a note and continues in a fresh session.
 *
 * - When a turn ends idle with the context past the window, and at least RESTART_GAP above the context its session
 *   started at (so a fresh session that starts large cannot loop), Helm asks for the note (restartAskNote).
 * - The reply that ends that turn is the note (restart_note). Once no subagent or command of the session's own process
 *   runs (they end with it) and no blocking question to the director is open, the session is closed and a fresh one is
 *   given restartMessage: its brief, the note, its worklist. The worktree is not touched; the task's checks, Done when
 *   ticks and worklist are in the database; commands Helm runs itself (hostjobs.ts) outlive the session and their notes
 *   reach the new one.
 * - The agent may choose this itself, earlier (fresh_context, builders and directors): its tool call saves the note
 *   and the restart follows at the turn's end on the same terms. The meter (meter.ts) gives it the facts to choose by;
 *   the window is only the backstop.
 */
export const RESTART_GAP = 150_000;
export const NOTE_MAX = 6000;

/** An agent chose to continue in a fresh session (fresh_context): its note is saved; the restart follows at its turn's end. */
export function chooseFresh(agent: Row, note: string): void {
  const text = note.trim().slice(0, NOTE_MAX) || '(no note was given)';
  run('UPDATE agents SET restart_note = ?, restart_asked_at = COALESCE(restart_asked_at, ?), restart_chosen = 1 WHERE id = ?', text, now(), agent.id);
}

/** What fresh_context answers: the restart is not yet, and nothing should start before it. */
export const FRESH_SAVED = 'Your note is saved. When this turn ends, Helm continues in a fresh session given your brief, this note and your worklist (your worktree, commits, uncommitted files and the commands Helm runs for you are untouched; their results reach the fresh session). It waits while a command or subagent of this session still runs. End your turn now with one short line; do not start new work in this session.';

/** The window a builder's session restarts at, or null (setting builder_context "No restart"). */
export function builderWindow(projectId: string): number | null {
  const v = Number(getChoice(projectId, 'builder_context'));
  return Number.isFinite(v) && v > 0 ? Math.max(100_000, v) : null;
}

/** Whether a builder whose session started at `base` and now holds `context` should restart at `window`. */
export const shouldRestart = (context: number, window: number | null, base: number | null | undefined) =>
  !!window && context >= window && context - (base ?? 0) >= RESTART_GAP;

const k = (n: number) => `${Math.round(n / 1000)}k`;

/** The turn that asks a builder for its restart note. */
export function restartAskNote(context: number, window: number): string {
  return [
    `<helm-note kind="context">Your context holds ${k(context)} tokens, past this project's builder window of ${k(window)}: every call re-reads all of it. After this turn Helm continues your task in a fresh session. Reply now with a short note for it (no tool calls needed), in this order:`,
    `- where the task stands;`,
    `- what you tried, and what did not work;`,
    `- what is next;`,
    `- files changed (committed or not) and your worktree's path and branch;`,
    `- commands that matter (the check, builds, how to run things);`,
    `- what you are waiting on (background commands, answers, requests).`,
    `The fresh session gets your brief, this note, your worklist and your worktree exactly as it is.</helm-note>`,
  ].join('\n');
}

/** A command of the session.s own process runs (not one Helm runs itself): it ends with the process, so a restart waits. */
export const commandsInProcess = (agentId: string) =>
  !!get("SELECT 1 AS x FROM running_commands WHERE session_agent_id = ? AND ended_at IS NULL AND helm_run = 0 AND started_at > ? LIMIT 1", agentId, now() - 2 * 3600_000);

/**
 * What a builder's or director's turn end does about its window: 'ask' for the note, 'restart' now, or null. `text` is
 * the turn's reply (the note when it was asked for); `idle` whether the turn ended idle with nothing pending on the
 * director; `window` the director's backstop (directorWindow, or a share of the model's window).
 */
export function restartStep(agent: Row, o: { context: number; text: string; ok: boolean; idle: boolean; busy: boolean; backstop?: boolean; window?: number | null }): 'ask' | 'restart' | null {
  // The backstop is a builder's (on its task) and a director's; a restart the agent chose (fresh_context) is either's.
  const director = !agent.parent_id;
  const backstop = (o.backstop ?? true) && (director || !!agent.task_id);
  if (!backstop && !agent.restart_chosen) return null;
  if (agent.restart_asked_at && !agent.restart_note && o.ok) {
    agent.restart_note = o.text.trim().slice(0, NOTE_MAX) || '(no note was given)';
    run('UPDATE agents SET restart_note = ? WHERE id = ?', agent.restart_note, agent.id);
  }
  if (!o.idle) return null;
  if (agent.restart_note) return o.busy ? null : 'restart';
  if (agent.restart_asked_at || !backstop) return null;
  // A director past its window is not asked for a note (it had the save turn and fresh_context): Helm writes it from its
  // worklist (directorNote).
  if (director) return !o.busy && shouldRestart(o.context, o.window ?? directorWindow(agent.project_id), agent.window_base) ? 'restart' : null;
  const window = builderWindow(agent.project_id);
  if (!shouldRestart(o.context, window, agent.window_base)) return null;
  agent.restart_asked_at = now();
  run('UPDATE agents SET restart_asked_at = ? WHERE id = ?', agent.restart_asked_at, agent.id);
  return 'ask';
}

/** The summaries' trigger of a restart: 'fresh' when the agent chose it (fresh_context), 'restart' at the window. */
export const restartTrigger = (agent: Row) => (agent.restart_chosen ? 'fresh' : 'restart');

/**
 * The restart itself, minus closing the process (runtime.ts): the summary row, the agent's session and window state
 * cleared, and the first message of its fresh session (the note it saved, its worklist and `brief`, the brief it
 * started with; a director has none: its system prompt holds its role).
 */
export function restartBuilder(agent: Row, context: number, brief: string, worklist: string): string {
  const director = !agent.parent_id;
  // A director's carried state, read before this restart is recorded (its user messages count from the last one).
  const carried = director ? freshDirectorParts(agent) : [];
  const note = String(agent.restart_note ?? (director ? directorNote(agent.id) : '(no note was given)'));
  const chosen = !!agent.restart_chosen;
  run(
    'INSERT INTO context_summaries (project_id, agent_id, task_id, at, trigger, pre_tokens, post_tokens, saved_first, saved) VALUES (?,?,?,?,?,?,?,?,?)',
    agent.project_id, agent.id, agent.task_id ?? null, now(), restartTrigger(agent), context || null, null, 1, JSON.stringify({ note: note.length }),
  );
  run('UPDATE agents SET session_id = NULL, window_base = NULL, restart_asked_at = NULL, restart_note = NULL, restart_chosen = NULL, save_asked_at = NULL WHERE id = ?', agent.id);
  touchProject(agent.project_id);
  const why = chosen ? `You chose to continue in a fresh session (the last one held ${k(context)} tokens of context).` : `Your last session reached ${k(context)} tokens of context, so Helm continues your ${director ? 'work' : 'task'} in this fresh one.`;
  const work = agent.parent_id
    ? ` Nothing else changed: your worktree, commits and uncommitted files are as you left them; commands Helm runs for you keep running and their results reach you here; your task's check runs and Done when ticks stand.`
    : ` Nothing else changed: tasks, discussions, requests and the agents' work stand as they were.`;
  return [
    `<helm-note kind="restart">${why}${work} Your earlier history is searchable (find with kind history and mine: true). Start from your note${agent.parent_id ? ': check your worktree with git status first' : ''}.</helm-note>`,
    ...(brief ? ['', brief] : []),
    '',
    '## Your note from the last session',
    note,
    '',
    '## Your worklist',
    worklist,
    ...carried,
  ].join('\n');
}

/** A director restarted at its window without a note of its own: Helm's, from its worklist. */
export function directorNote(agentId: string): string {
  const items = all("SELECT text, state FROM checklist WHERE agent_id = ? AND state IN ('doing', 'todo', 'blocked') ORDER BY sort, id", agentId);
  const of = (s: string) => items.filter((i) => i.state === s).map((i) => String(i.text));
  const parts = ([['In hand', of('doing')], ['Blocked', of('blocked')], ['Next', of('todo')]] as const).filter(([, l]) => l.length).map(([h, l]) => `${h}: ${l.join('; ')}.`);
  return `(Written by Helm: your session reached its window before you wrote a note.) ${parts.length ? parts.join(' ') : 'Your worklist has nothing open.'} Read the open requests, your work in flight and the user's last messages below before acting.`;
}

/** The user's last messages a fresh director gets verbatim: those since its last fresh start, at least USER_MIN, at most USER_MAX. */
export const USER_MIN = 3;
export const USER_MAX = 10;
const USER_EACH = 3000;
const USER_TOTAL = 15_000;

/**
 * What a fresh director session starts with besides its note and worklist: the open requests, its work in flight
 * (commands Helm runs for it, agents it started that are still at work) and the user's last messages verbatim.
 */
export function freshDirectorParts(agent: Row): string[] {
  const out: string[] = [];
  const requests = openRequestRows({ projectId: agent.project_id });
  const reqLine = (r: Row) => `- [[${r.id}]] ${r.title}${r.blocking ? ' (blocking)' : ''}${r.home_id ? ` on [[${r.home_id}]]` : ''}${r.agent_name ? `, from ${r.agent_name}` : ''}`;
  out.push('', '## Open requests (waiting on the user)');
  out.push(requests.length ? requests.slice(0, 30).map(reqLine).join('\n') + (requests.length > 30 ? `\n- and ${requests.length - 30} more` : '') : 'None.');
  const cmds = all('SELECT label, command, host_name, started_at FROM running_commands WHERE agent_id = ? AND ended_at IS NULL AND (helm_run = 1 OR started_at > ?) ORDER BY started_at', agent.id, now() - 2 * 3600_000);
  const agents = all("SELECT id, name, task_id, status, status_line FROM agents WHERE parent_id = ? AND status NOT IN ('closed', 'done') ORDER BY created_at", agent.id);
  const lines = [
    ...cmds.map((c) => `- command${c.host_name ? ` on ${c.host_name}` : ''} since ${dateTimeText(Number(c.started_at))}: ${String(c.label || c.command).slice(0, 160)} (its result reaches you here)`),
    ...agents.map((a) => `- [[${a.id}]] ${a.name} (${a.status})${a.task_id ? ` on [[${a.task_id}]]` : ''}${a.status_line ? `: ${String(a.status_line).slice(0, 160)}` : ''}`),
  ];
  out.push('', '## Your work in flight', lines.length ? lines.join('\n') : 'Nothing running.');
  // Since the last fresh start (at least USER_MIN, so a quiet spell still shows what the user last said), newest kept first.
  const last = Number(get("SELECT MAX(at) AS at FROM context_summaries WHERE agent_id = ? AND trigger IN ('fresh', 'restart')", agent.id)?.at ?? 0);
  const msgs = all("SELECT ts, data FROM events WHERE agent_id = ? AND kind = 'inbound' AND json_extract(data, '$.from.kind') = 'user' ORDER BY id DESC LIMIT ?", agent.id, USER_MAX)
    .filter((m, i) => i < USER_MIN || Number(m.ts) > last);
  const shown: string[] = [];
  let room = USER_TOTAL;
  for (const m of msgs) {
    const text = String(JSON.parse(String(m.data)).text ?? '');
    const cut = text.length > USER_EACH ? `${text.slice(0, USER_EACH)} [… cut: find with kind history and mine: true has the rest]` : text;
    if (cut.length > room) break;
    room -= cut.length;
    shown.unshift(`### ${dateTimeText(Number(m.ts))}\n${cut}`);
  }
  out.push('', "## The user's last messages to you, verbatim (oldest first)", ...(shown.length ? shown : ['None.']));
  return out;
}

/**
 * A builder moved to the other model by a usage limit (runtime.ts switchBackend): the first message of its fresh
 * session there, from its brief, the note it saved last (if any) and its worklist. Its session state is cleared by
 * the caller.
 */
export function fallbackFirstMessage(agent: Row, from: string, to: string, brief: string, worklist: string): string {
  const note = String(agent.restart_note ?? '(no note was saved: start from your worklist and the state of your worktree)');
  return [
    `<helm-note kind="model">${from} ran out of usage and stopped your last session, so Helm continues your task on ${to} in this fresh one. Nothing else changed: your worktree, commits and uncommitted files are as you left them, and your task's check runs and Done when ticks stand. Start from your note: check your worktree with git status first.</helm-note>`,
    '',
    brief,
    '',
    '## Your note from the last session',
    note,
    '',
    '## Your worklist',
    worklist,
  ].join('\n');
}
