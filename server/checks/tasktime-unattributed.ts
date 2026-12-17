// What the "Not attributed" part of a task's time (tasktime.ts) really is, on a backup of the live database.
//
//   node server/checks/tasktime-unattributed.ts [--db <helm.db backup>] [--n 50] [--json out.json]
//
// For the N most recent finished tasks: work time (worktime.ts), what computeTaskTime attributes and leaves
// unattributed, and every unattributed stretch of the driver's work time classified by what the database shows was
// happening then (a background command or host job, a heavy-job queue, other agents of the task, a question to the
// director, a permission, a rate limit, Helm down, the driver between turns or in a gap too long to charge, before its
// first event or after its last). Read-only on the copy it is given: never point it at the live file.
import '../testenv.ts';
import { SCRATCH } from '../testenv.ts';
import { DatabaseSync, backup } from 'node:sqlite';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const arg = (k: string) => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const src = arg('--db');
if (!src) throw new Error('--db <a backup copy of helm.db> is required');
const N = Number(arg('--n') ?? 50);
await backup(new DatabaseSync(src, { readOnly: true }), join(SCRATCH, 'helm.db'));

const { all } = await import('../db.ts');
const { computeTaskTime } = await import('../tasktime.ts');
const { activity } = await import('../activity.ts');
type Span = [number, number];

const merge = (spans: Span[]): Span[] => {
  const s = spans.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  const out: Span[] = [];
  for (const [a, b] of s) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
};
const minus = (x: Span[], y: Span[]): Span[] => {
  let cur = merge(x);
  for (const [c, d] of merge(y)) {
    const next: Span[] = [];
    for (const [a, b] of cur) {
      if (d <= a || c >= b) next.push([a, b]);
      else {
        if (c > a) next.push([a, c]);
        if (d < b) next.push([d, b]);
      }
    }
    cur = next;
  }
  return cur;
};
const intersect = (x: Span[], y: Span[]): Span[] => minus(x, minus(x, y));
const len = (x: Span[]) => merge(x).reduce((n, [a, b]) => n + b - a, 0);

const tasks = all("SELECT * FROM tasks WHERE kind = 'task' AND state = 'done' AND started_at IS NOT NULL AND finished_at IS NOT NULL AND driver_agent_id IS NOT NULL ORDER BY finished_at DESC LIMIT ?", N * 2);
// Instants Helm itself was down or not working: stretches of 3 min or more with no event from any agent at all.
const allTs = all('SELECT ts FROM events WHERE ts >= ? ORDER BY ts', Math.min(...tasks.map((t) => Number(t.started_at)))).map((r) => Number(r.ts));
const silent: Span[] = [];
for (let i = 1; i < allTs.length; i++) if (allTs[i] - allTs[i - 1] > 3 * 60_000) silent.push([allTs[i - 1] + 60_000, allTs[i]]);

function wokenBy(h: string): string {
  if (/^<task-notification|background (command|task)|Background command/i.test(h)) return 'a background run (Claude)';
  if (/^<helm-note kind="job"/.test(h)) return 'a Helm-run command or host job';
  if (/^<helm-note kind="host"/.test(h)) return 'a host or GPU grant';
  if (/^<manager-answer|^<agent-report from="Director"|^<task-message/.test(h)) return 'the director';
  if (/^<agent-report|^<agent-question|^<review-request/.test(h)) return 'an agent it runs';
  if (/^<user-answer|^<permission/.test(h)) return 'the user';
  if (/^<helm-note kind="(watchdog|progress)"/.test(h)) return 'a watchdog poke';
  if (/^<helm-note/.test(h)) return 'a Helm note';
  if (/^You are /.test(h)) return 'its first message';
  return h ? `other (${h.slice(0, 30)})` : 'nothing (no later message)';
}

const byKind = new Map<string, number>();
const totals = new Map<string, number>();
const rows: Record<string, unknown>[] = [];
let used = 0;
for (const t of tasks) {
  if (used >= N) break;
  const x = computeTaskTime(t);
  if (x.work_ms == null || x.work_ms < 60_000) continue;
  used++;
  const end = Number(t.finished_at);
  const driver = String(t.driver_agent_id);
  // Work stretches: Active less the user's requests and review consults (worktime.ts).
  const st = all('SELECT state, at FROM task_states WHERE task_id = ? ORDER BY at, id', t.id);
  const active: Span[] = [];
  let from: number | null = null;
  for (const r of st) {
    if (r.state === 'active' && from === null) from = Number(r.at);
    else if (r.state !== 'active' && from !== null) {
      active.push([from, Number(r.at)]);
      from = null;
    }
  }
  if (from !== null) active.push([from, end]);
  const userWaits = all("SELECT created_at a, COALESCE(answered_at, ?) b FROM inbox WHERE task_id = ? AND kind IN ('question','action','permission','agent_error') AND status != 'held' AND (decided_by IS NULL OR decided_by = 'user')", end, t.id).map((r): Span => [Number(r.a), Number(r.b)]);
  const reviews = all("SELECT created_at a, COALESCE(answered_at, ?) b FROM consults WHERE task_id = ? AND kind = 'review'", end, t.id).map((r): Span => [Number(r.a), Number(r.b)]);
  const work = minus(active, [...userWaits, ...reviews]);
  // Covered: the driver's spans from activity (as computeTaskTime charges them); the other agents' too, apart.
  const agents = all('SELECT id FROM agents WHERE parent_id IS NOT NULL AND (id = ? OR task_id = ? OR id IN (SELECT DISTINCT agent_id FROM token_usage WHERE task_id = ?))', driver, t.id, t.id).map((r) => String(r.id));
  const ids = new Set(agents);
  const mine: Span[] = [];
  const others: Span[] = [];
  for (const [a, b] of active) activity(all, t.project_id, a, b + 1, () => 0, () => 'x', undefined, { agents: ids, onSpan: (s) => (s.category === 'waiting_user' ? null : (s.agent_id === driver ? mine : others).push([s.at - s.ms, s.at])) });
  const gapsLeft = minus(work, mine);
  // The driver's events, to tell between turns from a gap too long, and before the first / after the last.
  const evs = all("SELECT ts, kind, CASE WHEN kind = 'inbound' THEN substr(json_extract(data, '$.text'), 1, 120) END AS head FROM events WHERE agent_id = ? AND ts >= ? AND ts <= ? AND kind IN ('inbound','text','tool','tool_result','result') ORDER BY id", driver, active[0]?.[0] ?? 0, end);
  const first = evs.length ? Number(evs[0].ts) : end;
  const last = evs.length ? Number(evs[evs.length - 1].ts) : end;
  // Between turns, by what woke the driver (the inbound message that ended the wait).
  const woke = new Map<string, Span[]>();
  const longGaps: Span[] = [];
  for (let i = 1; i < evs.length; i++) {
    const a = Number(evs[i - 1].ts);
    const b = Number(evs[i].ts);
    if (evs[i - 1].kind === 'result' || evs[i].kind === 'inbound') {
      const nxt = evs.slice(i).find((e) => e.kind === 'inbound');
      const k = `Between turns, woken by: ${wokenBy(String(nxt?.head ?? ''))}`;
      (woke.get(k) ?? woke.set(k, []).get(k)!).push([a, b]);
    } else longGaps.push([a, b]);
  }
  // What the database shows was happening.
  const inIds = JSON.stringify(agents);
  const bg = all('SELECT started_at a, COALESCE(ended_at, ?) b, background, helm_run, agent_id = ? AS mine FROM running_commands WHERE (task_id = ? OR agent_id IN (SELECT value FROM json_each(?)) OR session_agent_id IN (SELECT value FROM json_each(?))) AND started_at < ?', end, driver, t.id, inIds, inIds, end).map((r) => ({ k: `${r.background ? "bg" : "fg"}${r.helm_run ? "+helm" : ""}${r.mine ? "" : " (other agent)"}`, s: [Number(r.a), Number(r.b)] as Span }));
  const bgBy = new Map<string, Span[]>();
  for (const r of bg) (bgBy.get(r.k) ?? bgBy.set(r.k, []).get(r.k)!).push(r.s);
  const hostJobs = all('SELECT started_at a, COALESCE(ended_at, ?) b FROM host_jobs WHERE agent_id IN (SELECT value FROM json_each(?)) AND started_at < ?', end, inIds, end).map((r): Span => [Number(r.a), Number(r.b)]);
  const queued = all('SELECT asked_at a, COALESCE(started_at, ended_at, ?) b FROM heavy_jobs WHERE (task_id = ? OR agent_id IN (SELECT value FROM json_each(?))) AND asked_at < ?', end, t.id, inIds, end).map((r): Span => [Number(r.a), Number(r.b)]);
  const director = all("SELECT created_at a, COALESCE(answered_at, ?) b FROM consults WHERE kind = 'question' AND (task_id = ? OR asker_id IN (SELECT value FROM json_each(?)))", end, t.id, inIds).map((r): Span => [Number(r.a), Number(r.b)]);
  const perms = all("SELECT created_at a, COALESCE(answered_at, ?) b FROM inbox WHERE kind = 'permission' AND agent_id IN (SELECT value FROM json_each(?))", end, inIds).map((r): Span => [Number(r.a), Number(r.b)]);
  const limitAt = all("SELECT ts FROM events WHERE agent_id IN (SELECT value FROM json_each(?)) AND ts >= ? AND ts <= ? AND ((kind = 'error' AND data LIKE '%rate_limit%') OR (kind = 'note' AND data LIKE '%Usage limit%'))", inIds, active[0]?.[0] ?? 0, end).map((r) => Number(r.ts));
  const limited: Span[] = limitAt.map((a) => [a - 60_000, (evs.find((e) => Number(e.ts) > a)?.ts as number) ?? a]);
  const summarised = all("SELECT ts FROM events WHERE agent_id = ? AND kind = 'note' AND data LIKE '%summarised%' AND ts >= ? AND ts <= ?", driver, active[0]?.[0] ?? 0, end).map((r) => Number(r.ts));
  const summarising: Span[] = summarised.map((a) => [a - 10 * 60_000, a + 60_000]);
  const causes: [string, Span[]][] = [
    ['Rate limited', limited],
    ['Permission pending', perms],
    ['Question to the director pending', director],
    ['Waiting in a host or GPU queue', queued],
    ...[...bgBy].map(([k, v]): [string, Span[]] => [`Command running: ${k}`, v]),
    ['Host job running', hostJobs],
    ['Other agents of the task working', others],
    ['Context summarising', summarising],
    ['Before the driver\'s first event', [[0, first]]],
    ['After the driver\'s last event', [[last, end + 1]]],
    ['No agent anywhere had an event (Helm down?)', silent],
    ...woke,
    ['Gap within a turn too long to charge', longGaps],
  ];
  let left = gapsLeft;
  const per: Record<string, number> = {};
  for (const [name, spans] of causes) {
    const hit = intersect(left, spans);
    const ms = len(hit);
    if (ms) {
      per[name] = ms;
      totals.set(name, (totals.get(name) ?? 0) + ms);
    }
    left = minus(left, spans);
  }
  const rest = len(left);
  if (rest) {
    per['Unknown'] = rest;
    totals.set('Unknown', (totals.get('Unknown') ?? 0) + rest);
  }
  for (const i of x.items) if (!i.alongside && (i.key.startsWith("wait:") || i.key.startsWith("bg:") || i.kind === "other")) byKind.set(i.key.startsWith("bg:") ? "bg commands" : i.label, (byKind.get(i.key.startsWith("bg:") ? "bg commands" : i.label) ?? 0) + i.ms);
  rows.push({ task: t.id, title: t.title, work_ms: x.work_ms, measured_ms: x.measured_ms, other_ms: x.other_ms, share: x.other_ms / x.work_ms, unattributed_by_spans: len(gapsLeft), per });
}

const sum = [...totals.values()].reduce((a, b) => a + b, 0);
const shares = rows.map((r) => r.share as number).sort((a, b) => a - b);
const median = shares.length ? (shares[(shares.length - 1) >> 1] + shares[shares.length >> 1]) / 2 : 0;
const work = rows.reduce((n, r) => n + (r.work_ms as number), 0);
const other = rows.reduce((n, r) => n + (r.other_ms as number), 0);
console.log(`${rows.length} tasks; work ${(work / 3600_000).toFixed(1)} h; not attributed ${(other / 3600_000).toFixed(1)} h (${((100 * other) / work).toFixed(0)}%); median share ${(100 * median).toFixed(1)}%`);
for (const [k, v] of [...totals].sort((a, b) => b[1] - a[1])) console.log(`${k.padEnd(42)} ${(v / 3600_000).toFixed(2).padStart(7)} h ${((100 * v) / sum).toFixed(1).padStart(5)}%`);
console.log("--- rows charged by computeTaskTime:");
for (const [k, v] of [...byKind].sort((a, b) => b[1] - a[1])) console.log(`${k.padEnd(60)} ${(v / 3600_000).toFixed(2).padStart(7)} h ${((100 * v) / work).toFixed(1).padStart(5)}%`);
const out = arg('--json');
if (out) writeFileSync(out, JSON.stringify({ median, work, other, byKind: Object.fromEntries(byKind), totals: Object.fromEntries(totals), rows }, null, 1));
