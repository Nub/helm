import { all, get } from './db.ts';
import type { Row } from './db.ts';
import { turnInbound } from './turns.ts';
import { sinceSql } from './telemetryreset.ts';

/**
 * What woke a director and what it cost (item 8 of the analysis), and how often Helm's "user must act" note
 * (askcheck.ts) was right (item 9). Read from the history: a director turn is a token_usage row of a director
 * (`who` 'director', or no `who` and an agent with no parent); its result event is the first one at or after the row
 * (usage is recorded just before the result), and the inbound events since the previous result are what started it.
 */

export type WakeFilter = { project?: string | null; allTime?: boolean };
export type WakeLine = { cause: string; label: string; turns: number; tokens: number; prevTurns: number; prevTokens: number; share: number; lever: string | null };
export type Wake = { total: number; prevTotal: number; turns: number; prevTurns: number; lines: WakeLine[] };
export type AskAccuracy = { sent: number; right: number; nothing: number; pending: number; pct: number | null; flagged: boolean };

const LABEL: Record<string, string> = {
  user: "The user's message",
  'agent-report': "An agent's report",
  'agent-question': "An agent's question",
  'review-request': 'A review request',
  'manager-answer': 'An answer to a consult',
  'user-answer': "The user's answer to a request",
  'task-message': "The user's message in a task thread",
  'discussion-message': "The user's message in a discussion",
  'project-message': "Another project's message",
  'toolbox-question': 'A Toolbox question',
  'permission-requests': 'Permission requests',
  other: 'Something else',
};
const noteLabel = (k: string) => `Helm note: ${k}`;
export const causeLabel = (c: string) => (c.startsWith('note:') ? noteLabel(c.slice(5)) : (LABEL[c] ?? c));

const TAG = /^<(agent-report|user-answer|helm-note|task-message|discussion-message|project-message|toolbox-question|agent-question|review-request|manager-answer|permission-requests)([^>]*)>/;

/** What started a turn from its inbound events: the user's own words first, else the first message's tag. */
export function causeOf(inbound: Row[]): string {
  const one = (e: Row): string => {
    const text = String(e.data?.text ?? '').replace(/^<presence[^>]*>\s*/, '');
    const m = TAG.exec(text);
    if (!m) return e.data?.from?.kind === 'user' ? 'user' : 'other';
    if (m[1] === 'helm-note') return `note:${/\bkind="([^"]*)"/.exec(m[2])?.[1] ?? 'presence'}`;
    return m[1];
  };
  const causes = inbound.map(one);
  return causes.find((c) => c === 'user') ?? causes[0] ?? 'other';
}

const LEVER: Record<string, string> = {
  user: 'Short replies and fewer turns per message; keep the director to decisions',
  'agent-report': 'Fewer reports: workers end with one line, and the director need not answer routine ones',
  'agent-question': 'Answer from the brief and Spec; fewer consults',
  'manager-answer': 'Fewer consults',
  'user-answer': 'Batch requests so one answer carries more',
  'task-message': 'Reply once to a thread, not per post',
  'discussion-message': 'Reply once to a thread, not per post',
  'project-message': 'Agree fewer cross-project messages',
  'permission-requests': 'Allow the common commands so fewer prompts reach the director',
  'note:checks': 'Send fewer check notes: one per batch',
  'note:progress': 'Send progress notes less often, or only on a real change',
  'note:watch': 'Raise the watchdog thresholds or merge its notes',
  'note:presence': 'Presence notes: send only after a change',
  'note:user-ask': 'Fix the detector: it wakes the director for sentences that are not asks',
  'note:knowledge': 'Fewer knowledge prompts; batch them',
  'note:focus': 'Send the weekly note only when it changed',
  'note:context': 'Shorten the summary note or send it with the next message',
  'note:host': 'Send host notes only when an agent is affected',
  'note:job': 'Batch job results into one note',
  'note:watchdog': 'Raise the watchdog thresholds or merge its notes',
  'note:dashboards': 'Send dashboard notes once per batch',
  'note:nudge': 'Nudge less often',
};
const leverOf = (c: string) => LEVER[c] ?? (c.startsWith('note:') ? 'Send this note less often or fold it into another' : null);

/** The turns of [from, to) with their cause and tokens. */
function turnsOf(f: WakeFilter, from: number, to: number): { cause: string; tokens: number }[] {
  const rows = all(
    `SELECT u.agent_id, u.tokens, u.at FROM token_usage u JOIN agents a ON a.id = u.agent_id
     WHERE u.at >= ? AND u.at < ? AND (u.who = 'director' OR (u.who IS NULL AND a.parent_id IS NULL))${f.project ? ' AND u.project_id = ?' : ''}${sinceSql('u.at', 'u.project_id', f.allTime)} ORDER BY u.id`,
    from, to, ...(f.project ? [f.project] : []),
  );
  return rows.map((u) => {
    const res = get("SELECT id FROM events WHERE agent_id = ? AND kind = 'result' AND ts >= ? ORDER BY id LIMIT 1", u.agent_id, u.at);
    return { cause: causeOf(turnInbound(u.agent_id, res ? Number(res.id) : Number.MAX_SAFE_INTEGER)), tokens: Number(u.tokens) };
  });
}

/** Director turns and tokens by cause over [from, to), against [prevFrom, from), costliest first. */
export function wakeCost(f: WakeFilter, from: number, to: number, prevFrom: number): Wake {
  const cur = turnsOf(f, from, to);
  const prev = turnsOf(f, prevFrom, from);
  const by = new Map<string, WakeLine>();
  const line = (cause: string) => by.get(cause) ?? by.set(cause, { cause, label: causeLabel(cause), turns: 0, tokens: 0, prevTurns: 0, prevTokens: 0, share: 0, lever: null }).get(cause)!;
  for (const t of cur) (line(t.cause).turns++, (line(t.cause).tokens += t.tokens));
  for (const t of prev) (line(t.cause).prevTurns++, (line(t.cause).prevTokens += t.tokens));
  const total = cur.reduce((n, t) => n + t.tokens, 0);
  const lines = [...by.values()].sort((a, b) => b.tokens - a.tokens || b.prevTokens - a.prevTokens);
  for (const l of lines) {
    l.share = total ? Math.round((l.tokens / total) * 1000) / 10 : 0;
    l.lever = l.tokens > 0 ? leverOf(l.cause) : null;
  }
  return { total, prevTotal: prev.reduce((n, t) => n + t.tokens, 0), turns: cur.length, prevTurns: prev.length, lines };
}

/** Whether the agent filed a request between two events: an ask_user call that succeeded, or an inbox row of its own. */
function filedIn(agentId: string, fromId: number, toId: number, fromTs: number, toTs: number): boolean {
  if (get('SELECT 1 AS x FROM inbox WHERE agent_id = ? AND created_at >= ? AND created_at <= ?', agentId, fromTs, toTs)) return true;
  for (const t of all("SELECT data FROM events WHERE agent_id = ? AND kind = 'tool' AND id > ? AND id < ? AND data LIKE '%ask_user%'", agentId, fromId, toId)) {
    const d = JSON.parse(t.data);
    if (!String(d.name ?? '').endsWith('ask_user')) continue;
    const r = get("SELECT data FROM events WHERE agent_id = ? AND kind = 'tool_result' AND id > ? AND id < ? AND data LIKE ?", agentId, fromId, toId, `%${d.id}%`);
    if (r && JSON.parse(r.data).error !== true) return true;
  }
  return false;
}

/**
 * The "user must act" notes (askcheck.ts) sent in [from, to): each is right when its agent filed a request before
 * the turn it started ended, "nothing needed" when it did not; a note whose turn has not ended is pending.
 * Under half right is flagged.
 */
export function askAccuracy(f: WakeFilter, from: number, to: number): AskAccuracy {
  const notes = all(
    `SELECT e.id, e.agent_id, e.ts FROM events e JOIN agents a ON a.id = e.agent_id
     WHERE e.kind = 'inbound' AND e.ts >= ? AND e.ts < ? AND e.data LIKE '%<helm-note kind=\\"user-ask\\">%'${f.project ? ' AND a.project_id = ?' : ''}${sinceSql('e.ts', 'a.project_id', f.allTime)}`,
    from, to, ...(f.project ? [f.project] : []),
  );
  let right = 0, nothing = 0, pending = 0;
  for (const n of notes) {
    const res = get("SELECT id, ts FROM events WHERE agent_id = ? AND kind = 'result' AND id > ? ORDER BY id LIMIT 1", n.agent_id, n.id);
    if (!res) { pending++; continue; }
    if (filedIn(n.agent_id, n.id, res.id, n.ts, res.ts)) right++;
    else nothing++;
  }
  const sent = right + nothing + pending;
  const decided = right + nothing;
  const pct = decided ? Math.round((right / decided) * 100) : null;
  return { sent, right, nothing, pending, pct, flagged: pct != null && pct < 50 };
}

const tokensShort = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

export function askText(a: AskAccuracy): string {
  if (!a.sent) return '"User must act" notes: none sent in the last 7 days.';
  return `"User must act" notes: ${a.sent} sent in the last 7 days; ${a.right} followed by a filed request (right), ${a.nothing} by "nothing needed"${a.pending ? `, ${a.pending} not answered yet` : ''}${a.pct == null ? '' : `: ${a.pct}% right`}.${a.flagged ? ' Under half right: the detector wakes the director for nothing; tighten userasks.ts.' : ''}`;
}

export function wakeText(w: Wake): string {
  if (!w.turns) return 'Director wake-ups: no director turns in the last 7 days.';
  const lines = w.lines.filter((l) => l.tokens > 0 || l.turns > 0).slice(0, 8).map((l, i) => `${i + 1}. ${l.label}: ${l.turns} turn(s), ${tokensShort(l.tokens)} tokens (${l.share}%); week before ${l.prevTurns} turn(s), ${tokensShort(l.prevTokens)}${i === 0 && l.lever ? `. Lever: ${l.lever}` : ''}`);
  return [`Director wake-ups by cause, last 7 days (${w.turns} turns, ${tokensShort(w.total)} tokens; the 7 days before ${w.prevTurns} turns, ${tokensShort(w.prevTotal)}), costliest first:`, ...lines].join('\n');
}
