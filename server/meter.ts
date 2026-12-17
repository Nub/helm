import { get, now, run } from './db.ts';
import type { Row } from './db.ts';

/**
 * The per-turn meter: one line of facts an agent sees after each turn, so that managing its context is its own call
 * (fresh_context, contextsave.ts). `<helm-meter>context 212k · this task 1.4M tokens · 38 min · turn 17</helm-meter>`.
 *
 * - Builders and directors only. A builder's figures are its task's (tokens of every turn on the task, minutes since it
 *   started, its turns); a director's are its session's, counted again from its last fresh start or summary.
 * - It never takes a turn of its own: the line made at a turn's end rides on the next message the agent is given
 *   (runtime.ts deliver), and a single tool result that adds more than BIG_RESULT tokens carries one at once (the
 *   PostToolUse hook's additionalContext).
 * - Never the same line twice in a row.
 * Runner only: the pending and last lines live in this process; a restart of the runner loses at most one line.
 */

/** A tool result this large (tokens, estimated) carries the meter at once. */
export const BIG_RESULT = 20_000;

const pending = new Map<string, string>();
const last = new Map<string, string>();

/** Whether an agent gets the meter: a builder (on a task) or the director. */
export const metered = (agent: Row): boolean => !agent.quick && (!agent.parent_id || agent.role_id === 'builder');

const short = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(Math.max(0, Math.round(n))));

/** The meter's facts for `agent` holding `context` tokens: the line, without its tags. */
export function meterFacts(agent: Row, context: number, at = now()): string {
  const builder = !!agent.parent_id;
  // A director's session: from its last fresh start, else its last summary, else its start.
  const since = Number(
    builder ? agent.created_at : (agent.meter_since ?? get('SELECT MAX(at) AS at FROM context_summaries WHERE agent_id = ?', agent.id)?.at ?? agent.created_at),
  );
  const tokens = builder && agent.task_id
    ? Number(get('SELECT COALESCE(SUM(tokens), 0) AS n FROM token_usage WHERE task_id = ?', agent.task_id)?.n ?? 0)
    : Number(get('SELECT COALESCE(SUM(tokens), 0) AS n FROM token_usage WHERE agent_id = ? AND at >= ?', agent.id, since)?.n ?? 0);
  const min = Math.max(0, Math.round((at - since) / 60000));
  return `context ${short(context)} · ${builder ? 'this task' : 'this session'} ${short(tokens)} tokens · ${min} min · turn ${Number(agent.meter_turn ?? 0)}`;
}

const wrap = (facts: string) => `<helm-meter>${facts}</helm-meter>`;

/** A turn ended holding `context`: its turn is counted and its line waits for the next message. Returns the line. */
export function meterTurnEnd(agent: Row, context: number): string | null {
  if (!metered(agent)) return null;
  const turn = Number(agent.meter_turn ?? 0) + 1;
  run('UPDATE agents SET meter_turn = ? WHERE id = ?', turn, agent.id);
  const line = wrap(meterFacts({ ...agent, meter_turn: turn }, context));
  if (line === last.get(agent.id)) pending.delete(agent.id);
  else pending.set(agent.id, line);
  return line;
}

/** The line waiting for the agent's next message ('' when none), on its own line; it is then the last one shown. */
export function takeMeter(agentId: string): string {
  const line = pending.get(agentId);
  if (!line) return '';
  pending.delete(agentId);
  last.set(agentId, line);
  return `\n${line}`;
}

/** A rough token count of a tool's output, as the model will read it (about four characters a token). */
export function resultTokens(response: unknown): number {
  if (response == null) return 0;
  const s = typeof response === 'string' ? response : JSON.stringify(response) ?? '';
  return Math.round(s.length / 4);
}

/**
 * A tool result of `tokens` just came in on top of `context`: past BIG_RESULT, the line to add to it now (the context
 * it makes), else null. The turn's own line is still made at its end.
 */
export function meterForResult(agent: Row, context: number, tokens: number): string | null {
  if (!metered(agent) || tokens <= BIG_RESULT) return null;
  // Mid-turn: the turn under way.
  const line = wrap(meterFacts({ ...agent, meter_turn: Number(agent.meter_turn ?? 0) + 1 }, context + tokens));
  if (line === last.get(agent.id)) return null;
  last.set(agent.id, line);
  return line;
}

/** A fresh session: nothing waits from the last one, and a director's session figures start again. */
export function resetMeter(agent: Row): void {
  pending.delete(agent.id);
  last.delete(agent.id);
  if (!agent.parent_id) run('UPDATE agents SET meter_since = ?, meter_turn = 0 WHERE id = ?', now(), agent.id);
}
