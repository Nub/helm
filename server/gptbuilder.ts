import { accountFor, limitedUntil } from './accounts.ts';
import { clockText } from './clock.ts';
import { gptAvailable, isLimitMessage } from './codex.ts';
import { get, now, run } from './db.ts';
import type { Row } from './db.ts';
import { getChoice, getSetting } from './settings.ts';

/**
 * GPT builders (Spec: GPT as a secondary model): which model a builder runs on. Claude stays the default. With Codex
 * signed in (codex.ts gptAvailable), a task may name GPT (tasks.backend), a project may make GPT its builder model
 * (setting builder_model), and while Claude is out of usage new builders start on GPT (setting gpt_fallback, on by
 * default). Without the sign-in every answer here is Claude, as before. The session itself is gptbuildersession.ts.
 *
 * agents.backend is 'gpt' for an agent running on Codex, NULL for Claude. GPT's own usage limit (shared with the user's
 * ChatGPT use) is the one row of gpt_limit; when both are out, work waits.
 */

export type Backend = 'claude' | 'gpt';
export const GPT_ACCOUNT = 'gpt';
/** GPT's limit with no reset time known: tried again after this long. */
const UNKNOWN_RESET_MS = 30 * 60_000;

export const isGptAgent = (agent: Row | null | undefined) => agent?.backend === 'gpt';
export const backendLabel = (b: Backend | string | null | undefined) => (b === 'gpt' ? 'GPT' : 'Claude');

/** When GPT's plan is out of usage until, or null. */
export function gptLimitedUntil(at = now()): number | null {
  const u = get('SELECT limited_until FROM gpt_limit WHERE id = 1')?.limited_until;
  return u != null && Number(u) > at ? Number(u) : null;
}

/** GPT reported its usage limit: out until the reset (seconds or ms; parsed from Codex's message when not given). */
export function markGptLimited(resetsAt: number | null | undefined, message = '', at = now()) {
  const parsed = resetsAt ?? parseGptReset(message, at);
  const ms = parsed ? (parsed < 1e12 ? parsed * 1000 : parsed) : at + UNKNOWN_RESET_MS;
  run('INSERT OR REPLACE INTO gpt_limit (id, limited_until, limited_at, message) VALUES (1, ?, ?, ?)', Math.max(ms, at + 60_000), at, message.slice(0, 500));
}

/** Codex says "try again in 2 hours 5 minutes" or "in 37 minutes" or "at 3:00 PM": the first two are read, else null. */
export function parseGptReset(message: string, at = now()): number | null {
  const m = /try again in\s+(?:(\d+)\s*(?:days?|d)\b)?\s*,?\s*(?:(\d+)\s*(?:hours?|h)\b)?\s*,?\s*(?:(\d+)\s*(?:minutes?|mins?|m)\b)?/i.exec(message);
  if (!m || !(m[1] || m[2] || m[3])) return null;
  return at + ((Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 60 + Number(m[3] ?? 0)) * 60_000;
}

export const isGptLimit = (s: string) => isLimitMessage(s);

/** When the project's Claude account is out of usage until (accounts.ts: no account it may use has room), or null. */
export const claudeLimitedUntil = (projectId: string, at = now()) => limitedUntil(accountFor(projectId, at), at);

/** GPT may build here: Codex signed in, and the project's fallback or builder model or a task names it. */
export const gptReady = () => gptAvailable();
export const fallbackOn = (projectId: string) => gptReady() && getSetting(projectId, 'gpt_fallback');

/** The model a builder for `task` starts on now, and why; null with why when it must wait (both out of usage). */
export function builderBackend(projectId: string, task: Row | null | undefined, at = now()): { backend: Backend | null; why: string } {
  if (!gptReady()) return { backend: 'claude', why: '' };
  const chosen: Backend = task?.backend === 'gpt' || task?.backend === 'claude' ? task.backend : getChoice(projectId, 'builder_model') === 'gpt' ? 'gpt' : 'claude';
  const claudeOut = claudeLimitedUntil(projectId, at);
  const gptOut = gptLimitedUntil(at);
  const fallback = getSetting(projectId, 'gpt_fallback');
  if (chosen === 'gpt') {
    if (!gptOut) return { backend: 'gpt', why: task?.backend === 'gpt' ? 'chosen for this task' : "the project's builder model" };
    if (!claudeOut && fallback) return { backend: 'claude', why: `GPT is out of usage until ${clockText(gptOut)}` };
    return { backend: null, why: bothOutWhy(claudeOut, gptOut, fallback) };
  }
  if (!claudeOut) return { backend: 'claude', why: '' };
  if (fallback && !gptOut) return { backend: 'gpt', why: `Claude is out of usage until ${clockText(claudeOut)}` };
  // Without the fallback the builder starts on Claude as before (it waits there, on Claude's limit).
  if (!fallback) return { backend: 'claude', why: '' };
  return { backend: null, why: bothOutWhy(claudeOut, gptOut, fallback) };
}

function bothOutWhy(claudeOut: number | null, gptOut: number | null, fallback: boolean): string {
  const first = Math.min(...[claudeOut, fallback ? gptOut : null].filter((x): x is number => !!x));
  return `Claude and GPT are both out of usage: it starts ${Number.isFinite(first) ? clockText(first) : 'once one resets'}`;
}

/** A builder stopped by one model's limit continues on the other: the backend to move to, or null (it waits). */
export function fallbackFor(agent: Row, at = now()): Backend | null {
  if (!agent.parent_id || !agent.task_id || !gptReady()) return null;
  if (isGptAgent(agent)) return claudeLimitedUntil(agent.project_id, at) ? null : 'claude';
  if (!getSetting(agent.project_id, 'gpt_fallback') || gptLimitedUntil(at)) return null;
  return 'gpt';
}

/** The words for a builder's model on its task and transcript: "GPT" or "Claude", with why when it is not the usual. */
export const startedOn = (b: Backend, why: string) => (b === 'gpt' ? ` on GPT${why ? ` (${why})` : ''}` : why ? ` on Claude (${why})` : '');

/**
 * The user picks the model for a task's builders (the task page): 'gpt', 'claude', or null for the project's builder
 * model. A builder already on it keeps its model; the next one starts on this. Returns an error, or null.
 */
export function setTaskBackend(t: Row, model: unknown, by: (t: Row, text: string) => void): string | null {
  if (t.kind !== 'task') return 'Only tasks have a model.';
  const v = model === 'gpt' || model === 'claude' ? model : model == null || model === '' ? null : undefined;
  if (v === undefined) return 'The model is gpt, claude or empty (the project\'s builder model).';
  if (v === 'gpt' && !gptReady()) return 'GPT is not signed in: sign in under Setup › GPT first.';
  if ((t.backend ?? null) === v) return null;
  run('UPDATE tasks SET backend = ?, updated_at = ? WHERE id = ?', v, now(), t.id);
  by(t, v ? `You set its model to ${backendLabel(v)}.` : "You set its model to the project's builder model.");
  return null;
}
