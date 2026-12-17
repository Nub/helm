import { all, db, get, now, run } from './db.ts';
import type { Row } from './db.ts';
import { activity, commandKind } from './activity.ts';
import type { Category, Span } from './activity.ts';
import { commandGroup, commandText } from './commandgroups.ts';
import { minusSpans, spansTotal, taskTimes, workSpans } from './worktime.ts';
import { hostFreeWaitMs } from './commands.ts';
import { sinceSql } from './telemetryreset.ts';
import { taskWork, workTotal } from './usage.ts';
import { gptTaskUsage } from './codex.ts';

/**
 * Per task: where its time went, down to the model's time and each tool and command (the user's ask: "running test
 * x, rendering scene y, compiling"). Built from the transcripts of the task's agents in the task's Active stretches by
 * the same gap rules as the project view (activity.ts onSpan), so every second is charged once:
 *
 * - waiting for the model (thinking and writing), each tool by kind (reading, searching, editing, Helm's tools, web,
 *   subagents), each command by what it is (commandgroups.ts: its intent, from the agent's description when it gave one)
 *   with its runs, failed runs, re-runs and how much of it the agent sat idle on, and idle within a turn;
 * - "other": the task's work time (worktime.ts) the transcript does not account for (between turns, gaps too long to
 *   charge), never spread over the rest; the items and "other" add up to the work time;
 * - outside the work time: waiting on the user, on review, in the queue, and on a host being free.
 *
 * The task's driver is the main line; other agents and subagents ran alongside, so their items are listed as
 * "alongside" and not added into the sum. Kept per task in task_time (so it outlives history being reduced): computed
 * when a task finishes, backfilled once for finished tasks whose history exists, live for an Active task.
 */

db.exec(`CREATE TABLE IF NOT EXISTS task_time (
  task_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  data TEXT NOT NULL,
  computed_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS task_time_project ON task_time(project_id);`);

export const KINDS: Record<string, string> = {
  model: 'Waiting for the model',
  compile: 'Compiling and building',
  test: 'Running tests',
  run: 'Running and rendering',
  git: 'Git',
  script: 'Scripts',
  command: 'Other commands',
  files: 'Reading, searching, editing',
  helm: "Helm's tools",
  web: 'Web',
  subagents: 'Subagents',
  tools: 'Other tools',
  idle: 'Idle within a turn',
  starting: 'Starting and resuming',
  queue: 'Waiting for a host or GPU',
  agents: 'Waiting on other agents',
  director: 'Waiting for the director',
  rate: 'Rate limited',
  restart: 'Helm restarting',
  stopped: 'Stopped with nothing running',
  other: 'Not attributed',
};
/** Kinds that are waits inside the work time, not work ("working X · waiting Y"). */
export const WAIT_KINDS = new Set(['queue', 'director', 'rate', 'restart', 'stopped']);

export type Run = { at: number; ms: number; failed: boolean };
/** wait: a wait inside the work time, not work (WAIT_KINDS, and the waits on a background command). */
export type TimeItem = { kind: string; key: string; label: string; ms: number; idle_ms: number; runs: Run[]; failed: number; alongside: boolean; wait?: boolean };
export type TaskTime = {
  task_id: string;
  work_ms: number | null;
  /** What the transcripts account for on the main line; other_ms is the rest of the work time. */
  measured_ms: number;
  other_ms: number;
  /** Of the work time, what was waiting (items marked wait); absent in breakdowns kept before it was. */
  waiting_ms?: number;
  items: TimeItem[];
  kinds: { kind: string; label: string; ms: number }[];
  outside: { waiting_you_ms: number; review_ms: number; queued_ms: number; host_free_ms: number };
  /** gpt: GPT calls for the task (codex.ts gptTaskUsage), apart from Claude's tokens; absent in breakdowns kept before. */
  model: { turns: number; slow_turns: number; tokens: number; gpt?: { calls: number; tokens: number } };
  computed_at: number;
  /** TASK_TIME_VERSION it was computed by; absent: 1. */
  v?: number;
};

/** The version of these rules a kept breakdown was computed by (2: the waits between turns are attributed). */
export const TASK_TIME_VERSION = 2;

/** A run of the model longer than this is marked slow. */
export const SLOW_TURN_MS = 2 * 60_000;
const MAX_RUNS = 100;

const CMD_KIND: Partial<Record<Category, string>> = { cmd_build: 'compile', cmd_test: 'test', cmd_run: 'run', cmd_git: 'git', cmd_script: 'script', cmd_other: 'command' };
const FILE_LABEL: Partial<Record<Category, string>> = { reading: 'Reading files', searching: 'Searching the code', editing: 'Editing files' };

/** Which item a span is part of: its kind, a key that groups like with like, and its label. */
function itemOf(s: Span): { kind: string; key: string; label: string } {
  if (s.category === 'thinking') return { kind: 'model', key: 'model', label: 'Waiting for the model (thinking and writing)' };
  if (FILE_LABEL[s.category]) return { kind: 'files', key: s.category, label: FILE_LABEL[s.category]! };
  if (s.category === 'helm') {
    const name = String(s.tool ?? '').replace(/^mcp__helm__/, '');
    return { kind: 'helm', key: `helm:${name}`, label: `Helm: ${name || 'a tool'}` };
  }
  if (s.category === 'subagents') return { kind: 'subagents', key: 'subagents', label: 'Subagents (while the driver waited)' };
  if (s.category === 'idle') return { kind: 'idle', key: 'idle', label: 'Idle within a turn' };
  if (s.category === 'other_tools') {
    const name = String(s.tool ?? 'a tool');
    return /^(WebSearch|WebFetch)$/.test(name) ? { kind: 'web', key: `web:${name}`, label: name === 'WebSearch' ? 'Searching the web' : 'Reading web pages' } : { kind: 'tools', key: `tool:${name}`, label: name.replace(/^mcp__/, '').replace(/__/g, ': ') };
  }
  // A command (and its waits, already charged to what a wait loop waited on).
  const command = commandText(s.command ?? '');
  const g = commandGroup(command);
  const cat = s.category === 'cmd_wait' ? commandKind(command) : s.category;
  const kind = CMD_KIND[cat] ?? (g.key === 'wait loop' ? 'command' : 'command');
  return { kind, key: `cmd:${g.key}`, label: g.intent };
}

/** The task's Active stretches (its state history), else started to finished. */
function windows(t: Row, end: number): [number, number][] {
  const rows = all('SELECT state, at FROM task_states WHERE task_id = ? ORDER BY at, id', t.id);
  const out: [number, number][] = [];
  let from: number | null = null;
  for (const r of rows) {
    if (r.state === 'active' && from === null) from = Number(r.at);
    else if (r.state !== 'active' && from !== null) {
      out.push([from, Number(r.at)]);
      from = null;
    }
  }
  if (from !== null) out.push([from, end]);
  if (!out.length && t.started_at) out.push([Number(t.started_at), end]);
  return out;
}

type S = [number, number];
const meet = (x: S[], y: S[]): S[] => minusSpans(x, minusSpans(x, y));
type WaitItem = { kind: string; key: string; label: string; ms: number; runs: Run[]; wait?: boolean };

/** What woke the driver after it ended a turn, from the message's head: the wait it ended, if one is known. */
function wokenBy(head: string, before: string): 'restart' | 'rate' | 'queue' | 'stopped' | null {
  if (/^<helm-note>Helm was updated|^<agent-report from="Director"[^>]*>\s*Helm was restarted/.test(head)) return 'restart';
  if (/usage limit has reset/i.test(head) || /hit your [\w ]*limit/i.test(before)) return 'rate';
  if (/^<helm-note kind="host">Your turn/.test(head)) return 'queue';
  // Nudged: the director or a watchdog woke a driver that had stopped with nothing in hand.
  if (/^<agent-report from="Director"|^<helm-note kind="(watchdog|progress)"|^<helm-note>The user is (still away|back)/.test(head)) return 'stopped';
  return null;
}

/**
 * The work time the transcript's gap rules leave out (above all the waits between turns: activity charges nothing
 * before an inbound message), told by what the database shows was happening then. In order, each stretch charged to
 * the first that covers it: Helm restarting (the driver woken by the restart note), rate limited (a rate-limit error,
 * or woken when a usage limit reset), a question to the director open, a host or GPU queue (a parked command until it
 * ran, a heavy job until it started, or woken by a grant), one of the driver's background or Helm-run commands running
 * (one item per command group), other agents of the task working, starting and resuming (before the driver's first
 * event of an Active stretch, and context summarising), and stopped with nothing running until a nudge woke it. At
 * most `budget` (the unattributed time) is charged; the rest stays "Not attributed".
 */
function waitsOf(t: Row, end: number, win: S, main: string, mainSpans: S[], others: S[], budget: number): WaitItem[] {
  const work = meet(workSpans(t, end) ?? [win], [win]);
  let left = minusSpans(work, mainSpans);
  if (!left.length) return [];
  const from = left[0][0];
  const evs = all(
    `SELECT ts, kind, CASE WHEN kind IN ('inbound', 'result', 'note') THEN substr(json_extract(data, '$.text'), 1, 160) WHEN kind = 'error' THEN substr(json_extract(data, '$.message'), 1, 80) END AS head
       FROM events WHERE agent_id = ? AND ts >= ? AND ts <= ? AND kind IN ('inbound', 'text', 'tool', 'tool_result', 'result', 'note', 'error') ORDER BY id`,
    main, from - 6 * 3600_000, end,
  );
  const tr = evs.filter((e) => e.kind !== 'note' && e.kind !== 'error');
  const nextAfter = (ts: number, kind?: string) => Number(tr.find((e) => e.ts > ts && (!kind || e.kind === kind))?.ts ?? end);
  // Between turns, by what woke it.
  const woke: Record<string, S[]> = { restart: [], rate: [], queue: [], stopped: [] };
  for (let i = 1; i < tr.length; i++) {
    const p = tr[i - 1];
    if (p.kind !== 'result' && tr[i].kind !== 'inbound') continue;
    const wake = tr.slice(i).find((e) => e.kind === 'inbound');
    const why = wokenBy(String(wake?.head ?? ''), String(p.head ?? ''));
    if (why) woke[why].push([Number(p.ts), Number(tr[i].ts)]);
  }
  const rateErrs = evs.filter((e) => e.kind === 'error' && /rate_limit/.test(String(e.head))).map((e): S => [Number(e.ts), nextAfter(Number(e.ts))]);
  const director = all("SELECT created_at, COALESCE(answered_at, ?) AS done_at FROM consults WHERE asker_id = ? AND kind = 'question' AND created_at < ? AND COALESCE(answered_at, ?) > ?", end, main, end, end, from).map((r): S => [Number(r.created_at), Number(r.done_at)]);
  const parked = all('SELECT p.parked_at, r.started_at FROM parked_commands p LEFT JOIN running_commands r ON r.id = p.id WHERE p.agent_id = ? AND p.parked_at < ? AND p.parked_at > ?', main, end, from - 6 * 3600_000).map((r): S => [Number(r.parked_at), r.started_at != null ? Number(r.started_at) : nextAfter(Number(r.parked_at), 'inbound')]);
  const heavy = all('SELECT asked_at, COALESCE(started_at, ended_at) AS s FROM heavy_jobs WHERE agent_id = ? AND asked_at < ? AND COALESCE(started_at, ended_at, ?) > ?', main, end, end, from).map((r): S => [Number(r.asked_at), Number(r.s ?? end)]);
  const commands = all('SELECT command, started_at, COALESCE(ended_at, ?) AS ended_at FROM running_commands WHERE (agent_id = ? OR session_agent_id = ?) AND started_at < ? AND COALESCE(ended_at, ?) > ? ORDER BY started_at', end, main, main, end, end, from);
  const byGroup = new Map<string, { kind: string; label: string; spans: S[] }>();
  for (const c of commands) {
    const command = commandText(String(c.command));
    const g = commandGroup(command);
    const cat = commandKind(command);
    const k = byGroup.get(g.key) ?? byGroup.set(g.key, { kind: CMD_KIND[cat] ?? 'command', label: `Waiting on a background command: ${g.intent}`, spans: [] }).get(g.key)!;
    k.spans.push([Number(c.started_at), Number(c.ended_at)]);
  }
  // Starting: an Active stretch to the driver's first event in it; summarising: the note before it to the note after.
  const starting: S[] = [[win[0], Math.min(win[1], nextAfter(win[0] - 1))]];
  const notes = evs.filter((e) => e.kind === 'note');
  for (const n of notes) if (/^Context about to be summarised/.test(String(n.head))) starting.push([Number(n.ts), Number(notes.find((m) => m.ts > n.ts && /^Context summarised/.test(String(m.head)))?.ts ?? n.ts)]);
  const causes: { kind: string; key: string; label: string; spans: S[]; wait?: boolean }[] = [
    { kind: 'restart', key: 'wait:restart', label: 'Helm restarting (an update)', spans: woke.restart, wait: true },
    { kind: 'rate', key: 'wait:rate', label: 'Rate limited (an account limit)', spans: [...woke.rate, ...rateErrs], wait: true },
    { kind: 'director', key: 'wait:director', label: 'Waiting for the director to answer', spans: director, wait: true },
    { kind: 'queue', key: 'wait:queue', label: 'Waiting for a host or GPU (parked or queued)', spans: [...parked, ...heavy, ...woke.queue], wait: true },
    ...[...byGroup].map(([key, g]) => ({ kind: g.kind, key: `bg:${key}`, label: g.label, spans: g.spans })),
    { kind: 'agents', key: 'wait:agents', label: 'Waiting on other agents of the task', spans: others },
    { kind: 'starting', key: 'wait:starting', label: 'Starting and resuming (process start, context summarising)', spans: starting },
    { kind: 'stopped', key: 'wait:stopped', label: 'Stopped with nothing running, until nudged', spans: woke.stopped, wait: true },
  ];
  const out: WaitItem[] = [];
  for (const c of causes) {
    if (budget <= 0) break;
    const hit = meet(left, c.spans);
    let ms = spansTotal(hit);
    if (ms < 1000) continue;
    left = minusSpans(left, c.spans);
    ms = Math.min(ms, budget);
    budget -= ms;
    const runs = hit.map(([a, b]) => ({ at: a, ms: b - a, failed: false }));
    out.push({ kind: c.kind, key: c.key, label: c.label, ms, runs: runs.length > MAX_RUNS ? [...runs].sort((a, b) => b.ms - a.ms).slice(0, MAX_RUNS).sort((a, b) => a.at - b.at) : runs, ...(c.wait ? { wait: true } : {}) });
  }
  return out;
}

/** Compute a task's breakdown from what the database holds now. */
export function computeTaskTime(t: Row, at = now()): TaskTime {
  const end = t.finished_at != null && (t.state === 'done' || t.state === 'dropped') ? Number(t.finished_at) : at;
  // Its agents: the driver, agents and subagents on it, and any whose turns were counted for it; never the director.
  const agents = all(
    `SELECT id, parent_id FROM agents WHERE parent_id IS NOT NULL AND (id = ? OR task_id = ? OR id IN (SELECT DISTINCT agent_id FROM token_usage WHERE task_id = ?))`,
    t.driver_agent_id ?? '', t.id, t.id,
  );
  const ids = new Set(agents.map((a) => String(a.id)));
  const wins = windows(t, end);
  const spans: (Span & { w: number })[] = [];
  wins.forEach(([a, b], w) => b > a && ids.size && activity(all, t.project_id, a, b + 1, () => 0, () => 'x', undefined, { agents: ids, onSpan: (s) => spans.push({ ...s, w }) }));
  // The main line of each Active stretch: the driver if it worked in it, else the agent with the most measured time
  // there (a task whose driver was replaced: the earlier driver's stretches are its main line).
  const mains = wins.map((_, w) => {
    const per = new Map<string, number>();
    for (const s of spans) if (s.w === w && s.category !== 'waiting_user') per.set(s.agent_id, (per.get(s.agent_id) ?? 0) + s.ms);
    return t.driver_agent_id && per.has(t.driver_agent_id) ? String(t.driver_agent_id) : ([...per].sort((x, y) => y[1] - x[1])[0]?.[0] ?? null);
  });
  const items = new Map<string, TimeItem & { calls: Map<string, Run> }>();
  let turns = 0;
  let slow = 0;
  for (const s of spans) {
    if (s.category === 'waiting_user') continue;
    const it = itemOf(s);
    const alongside = s.agent_id !== mains[s.w];
    const key = `${alongside ? 'a:' : ''}${it.key}`;
    const item = items.get(key) ?? items.set(key, { ...it, ms: 0, idle_ms: 0, runs: [], failed: 0, alongside, calls: new Map() }).get(key)!;
    item.ms += s.ms;
    if (s.category === 'cmd_wait' || s.category === 'idle') item.idle_ms += s.ms;
    // One run per tool call (its parts add up), or per stretch of the model's time.
    const runKey = s.category === 'thinking' ? `t:${s.agent_id}:${s.at}` : `${s.agent_id}:${s.call ?? s.at}`;
    const r = item.calls.get(runKey) ?? item.calls.set(runKey, { at: s.at - s.ms, ms: 0, failed: false }).get(runKey)!;
    r.ms += s.ms;
    r.at = Math.min(r.at, s.at - s.ms);
    r.failed ||= s.failed;
    if (s.category === 'thinking' && !alongside) {
      turns++;
      if (s.ms >= SLOW_TURN_MS) slow++;
    }
  }
  const list: TimeItem[] = [...items.values()]
    .map(({ calls, ...i }) => {
      const runs = [...calls.values()].sort((a, b) => a.at - b.at);
      return { ...i, runs: runs.length > MAX_RUNS ? [...runs].sort((a, b) => b.ms - a.ms).slice(0, MAX_RUNS).sort((a, b) => a.at - b.at) : runs, failed: runs.filter((r) => r.failed).length };
    })
    .sort((a, b) => Number(a.alongside) - Number(b.alongside) || b.ms - a.ms);
  const measured = list.filter((i) => !i.alongside).reduce((n, i) => n + i.ms, 0);
  const times = taskTimes(t, at);
  const work = times.workMs;
  let other = work == null ? 0 : Math.max(0, work - measured);
  // The work time the transcript's gap rules leave out, by what the database shows was happening then.
  if (other > 0) {
    const found = new Map<string, TimeItem>();
    wins.forEach((win, w) => {
      const main = mains[w];
      if (!main || other <= 0) return;
      const mine = spans.filter((s) => s.w === w && s.category !== 'waiting_user');
      const mainSpans = mine.filter((s) => s.agent_id === main).map((s): S => [s.at - s.ms, s.at]);
      const others = mine.filter((s) => s.agent_id !== main).map((s): S => [s.at - s.ms, s.at]);
      for (const it of waitsOf(t, end, win, main, mainSpans, others, other)) {
        const had = found.get(it.key);
        if (had) {
          had.ms += it.ms;
          had.runs.push(...it.runs);
          if (it.key.startsWith('bg:')) had.idle_ms += it.ms;
        } else found.set(it.key, { ...it, idle_ms: it.key.startsWith('bg:') ? it.ms : 0, failed: 0, alongside: false });
        other -= it.ms;
      }
    });
    list.push(...found.values());
    list.sort((a, b) => Number(a.alongside) - Number(b.alongside) || b.ms - a.ms);
  }
  if (other > 0) list.push({ kind: 'other', key: 'other', label: 'Not attributed (gaps the transcript and the records do not explain)', ms: other, idle_ms: 0, runs: [], failed: 0, alongside: false });
  const kinds = Object.keys(KINDS)
    .map((k) => ({ kind: k, label: KINDS[k], ms: list.filter((i) => i.kind === k && !i.alongside).reduce((n, i) => n + i.ms, 0) }))
    .filter((k) => k.ms > 0)
    .sort((a, b) => b.ms - a.ms);
  const p = times.parts;
  return {
    task_id: t.id,
    work_ms: work,
    measured_ms: measured,
    other_ms: other,
    waiting_ms: list.filter((i) => !i.alongside && i.wait).reduce((n, i) => n + i.ms, 0),
    items: list,
    kinds,
    outside: { waiting_you_ms: p?.waitingYouMs ?? 0, review_ms: p?.reviewMs ?? 0, queued_ms: p?.queuedMs ?? 0, host_free_ms: hostFreeWaitMs(t.id) },
    model: { turns, slow_turns: slow, tokens: workTotal(taskWork(t.id)), gpt: gptTaskUsage(t.id) },
    computed_at: at,
    v: TASK_TIME_VERSION,
  };
}

/** Keep a finished task's breakdown (task_time). Never throws: it must not break a finish. */
export function recordTaskTime(taskId: string) {
  try {
    const t = get("SELECT * FROM tasks WHERE id = ? AND kind = 'task'", taskId);
    if (!t || !t.started_at) return;
    const x = computeTaskTime(t);
    run('INSERT OR REPLACE INTO task_time (task_id, project_id, data, computed_at) VALUES (?,?,?,?)', t.id, t.project_id, JSON.stringify(x), x.computed_at);
  } catch (err) {
    console.warn(`task time: ${String((err as Error)?.message ?? err).slice(0, 200)}`);
  }
}

/** A task's breakdown: kept for a finished one, computed now for one still open. */
export function taskTime(taskId: string): TaskTime | null {
  const t = get("SELECT * FROM tasks WHERE id = ? AND kind = 'task'", taskId);
  if (!t || !t.started_at) return null;
  if (t.state === 'done' || t.state === 'dropped') {
    const kept = get('SELECT data FROM task_time WHERE task_id = ?', t.id);
    if (kept) return JSON.parse(kept.data);
  }
  return computeTaskTime(t);
}

/**
 * Once, in small steps: finished tasks with no kept breakdown get one, and those kept by an older version of these
 * rules (TASK_TIME_VERSION) are computed again while their driver's transcript still has its tool results (history
 * reduction drops them, and a breakdown from what is left would be worse than the kept one). Returns how many it did.
 */
export function backfillTaskTime(limit = 50): number {
  const rows = all(
    `SELECT t.id FROM tasks t LEFT JOIN task_time x ON x.task_id = t.id
      WHERE t.kind = 'task' AND t.state IN ('done', 'dropped') AND t.started_at IS NOT NULL
        AND (x.task_id IS NULL OR (COALESCE(json_extract(x.data, '$.v'), 1) < ? AND EXISTS (SELECT 1 FROM events e WHERE e.agent_id = t.driver_agent_id AND e.kind = 'tool_result' AND e.ts >= t.started_at AND e.ts <= t.finished_at)))
      ORDER BY t.finished_at DESC LIMIT ?`,
    TASK_TIME_VERSION, limit,
  );
  for (const r of rows) recordTaskTime(r.id);
  return rows.length;
}

/** "42 min · mostly compiling": the header of the task page's card. */
export function headline(x: TaskTime): string {
  const big = x.items.find((i) => !i.alongside && i.kind !== 'other') ?? x.items[0];
  const work = x.work_ms ?? x.measured_ms;
  const m = Math.round(work / 60_000);
  const dur = m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`;
  return big ? `${dur} · mostly ${big.label.charAt(0).toLowerCase()}${big.label.slice(1)}` : dur;
}

const mins = (ms: number) => (ms >= 3600_000 ? `${(ms / 3600_000).toFixed(1)} h` : ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)} s`);

/** The five things that took longest, in a sentence. */
export function topSentence(x: TaskTime): string {
  return x.items
    .filter((i) => !i.alongside && i.kind !== 'other')
    .slice(0, 5)
    .map((i) => `${i.label}: ${mins(i.ms)}${i.runs.length > 1 && i.kind !== 'model' ? ` over ${i.runs.length} runs` : ''}${i.failed ? ` (${i.failed} failed)` : ''}`)
    .join('; ');
}

/** For the director (get_telemetry task): the whole breakdown as lines. */
export function taskTimeText(x: TaskTime): string {
  const lines = [
    `Work time ${x.work_ms == null ? 'unknown' : mins(x.work_ms)}${x.waiting_ms && x.work_ms ? ` (working ${mins(x.work_ms - x.waiting_ms)} · waiting ${mins(x.waiting_ms)})` : ''}; the transcript accounts for ${mins(x.measured_ms)}${x.other_ms ? `, ${mins(x.other_ms)} not attributed` : ''}.`,
    `Biggest: ${topSentence(x) || 'nothing measured'}.`,
    `Model: ${x.model.turns} stretches, ${x.model.slow_turns} over ${SLOW_TURN_MS / 60_000} min; ${Math.round(x.model.tokens / 1000)}k work tokens${x.model.gpt?.calls ? `; GPT apart: ${x.model.gpt.calls} call${x.model.gpt.calls === 1 ? '' : 's'}, ${Math.round(x.model.gpt.tokens / 1000)}k tokens` : ''}.`,
    ...x.items.map((i) => `- ${i.alongside ? '(alongside) ' : ''}${KINDS[i.kind]} · ${i.label}: ${mins(i.ms)}${i.runs.length > 1 ? `, ${i.runs.length} runs` : ''}${i.failed ? `, ${i.failed} failed` : ''}${i.idle_ms ? `, ${mins(i.idle_ms)} idle on it` : ''}${i.wait ? ' (a wait)' : ''}`),
    `Outside the work time: waiting on you ${mins(x.outside.waiting_you_ms)}, review ${mins(x.outside.review_ms)}, queued ${mins(x.outside.queued_ms)}, a host free while a heavy job waited ${mins(x.outside.host_free_ms)}.`,
  ];
  return lines.join('\n');
}

/** Across a project's tasks finished in [from, to): which items cost the most (by key), and in how many tasks. */
export function slowestItems(projectId: string | null, from: number, to: number, limit = 10, allTime = false): { kind: string; key: string; label: string; ms: number; tasks: number; runs: number }[] {
  const rows = all(
    `SELECT x.data FROM task_time x JOIN tasks t ON t.id = x.task_id WHERE t.finished_at >= ? AND t.finished_at < ? ${projectId ? 'AND x.project_id = ?' : ''}${sinceSql('t.finished_at', 'x.project_id', allTime)}`,
    from, to, ...(projectId ? [projectId] : []),
  );
  const sum = new Map<string, { kind: string; key: string; label: string; ms: number; tasks: number; runs: number }>();
  for (const r of rows) {
    const x = JSON.parse(r.data) as TaskTime;
    for (const i of x.items) {
      if (i.kind === 'other' || i.kind === 'idle') continue;
      const s = sum.get(i.key) ?? sum.set(i.key, { kind: i.kind, key: i.key, label: i.label, ms: 0, tasks: 0, runs: 0 }).get(i.key)!;
      s.ms += i.ms;
      s.tasks++;
      s.runs += i.runs.length;
    }
  }
  return [...sum.values()].sort((a, b) => b.ms - a.ms).slice(0, limit);
}

/** A finished task's biggest item, for the slowest-tasks table. */
export function biggestOf(taskId: string): string | null {
  const kept = get('SELECT data FROM task_time WHERE task_id = ?', taskId);
  if (!kept) return null;
  const x = JSON.parse(kept.data) as TaskTime;
  const big = x.items.find((i) => !i.alongside && i.kind !== 'other');
  return big ? `${big.label} (${mins(big.ms)})` : null;
}

let timer: NodeJS.Timeout | null = null;
/** Runner: fill finished tasks' breakdowns a few at a time, every minute until none are left. */
export function startTaskTimeBackfill() {
  if (timer) return;
  timer = setInterval(() => {
    try {
      if (!backfillTaskTime(20) && timer) {
        clearInterval(timer);
        timer = null;
      }
    } catch (err) {
      console.error('Task time backfill:', err);
    }
  }, 60_000);
  timer.unref?.();
}
