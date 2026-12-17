import { all, get, now } from './db.ts';
import type { Row } from './db.ts';
import { QUEUE_ORDER } from './tasks.ts';
import { openRequestRows } from './reqstate.ts';
import { sectionTree, pathNames } from './sections.ts';
import { doneTimes } from './worktime.ts';
import { doneWhenItems, doneWhenTicks } from './donewhen.ts';

/**
 * The Timeline page's Timeline view (web/src/timeline.tsx): each task as a bar over time, built from its recorded state history
 * (task_states) and the stretches it waited on the user, with waits-for links, its builder and Spec section, and the
 * Scheduled queue projected ahead from typical work times. The throughput and flow charts are drawn from the same rows.
 *
 * Web side only (the API imports it, the runner does not): it reads what worktime.ts reads and changes nothing.
 */

/** queued: Waiting or Scheduled; active: Active and working; you: waiting on the user (Planning, Paused, or an open request while Active). */
export type SegKind = 'queued' | 'active' | 'you';
export type Seg = { kind: SegKind; from: number; to: number };
type Span = [number, number];
export type StatePiece = [string, number, number];

/** The states a task was in, [state, from, to], from `start` to `end`, from its task_states rows (ordered by time). */
export function stateLine(rows: { from_state?: string | null; state?: string; at?: number }[], start: number, end: number): StatePiece[] {
  if (!rows.length) return [];
  const out: StatePiece[] = [];
  let state = String(rows[0].from_state ?? rows[0].state);
  let from = start;
  for (const r of rows) {
    const at = Math.max(start, Math.min(Number(r.at), end));
    if (at > from) out.push([state, from, at]);
    state = String(r.state);
    from = Math.max(from, at);
  }
  if (end > from) out.push([state, from, end]);
  return out;
}

const KIND: Record<string, SegKind | undefined> = { waiting: 'queued', scheduled: 'queued', planning: 'you', paused: 'you', active: 'active' };

/**
 * A bar's segments from its state line and the stretches it waited on the user: Waiting and Scheduled are queued,
 * Planning and Paused are waiting on you, Active is active except where a request to the user was open. Done and
 * dropped end the bar. Touching segments of one kind are joined.
 */
export function barSegments(line: StatePiece[], userWaits: Span[]): Seg[] {
  const out: Seg[] = [];
  const push = (kind: SegKind, from: number, to: number) => {
    if (to <= from) return;
    const last = out[out.length - 1];
    if (last && last.kind === kind && last.to >= from) last.to = Math.max(last.to, to);
    else out.push({ kind, from, to });
  };
  const waits = [...userWaits].filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  for (const [state, a, b] of line) {
    const kind = KIND[state];
    if (!kind) continue;
    if (kind !== 'active') {
      push(kind, a, b);
      continue;
    }
    let at = a;
    for (const [wa, wb] of waits) {
      if (wb <= at || wa >= b) continue;
      push('active', at, Math.max(at, wa));
      push('you', Math.max(at, wa), Math.min(b, wb));
      at = Math.min(b, wb);
    }
    push('active', at, b);
  }
  return out;
}

/** Wall-clock time Active (work plus any waits inside it), the measure the projection uses. */
const activeWall = (line: StatePiece[]) => line.filter(([s]) => s === 'active').reduce((n, [, a, b]) => n + b - a, 0);

export const median = (xs: number[]): number | null => {
  const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!s.length) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/**
 * The folder a task works in, from its touches: each path's folder (its file name and any glob dropped), cut to two
 * levels, and the one most of them share (the first on a tie). '' when it lists none.
 */
export function folderOf(touches: string[]): string {
  const n = new Map<string, number>();
  for (const raw of touches) {
    const parts = String(raw).trim().replace(/^\.\//, '').split('/').filter(Boolean);
    while (parts.length && /[*?{]/.test(parts[parts.length - 1])) parts.pop();
    if (parts.length > 1 && parts[parts.length - 1].includes('.')) parts.pop();
    else if (parts.length === 1 && parts[0].includes('.')) parts.splice(0, 1, 'Top level');
    const dir = parts.slice(0, 2).join('/');
    if (dir) n.set(dir, (n.get(dir) ?? 0) + 1);
  }
  let best = '';
  for (const [d, c] of n) if (!best || c > n.get(best)!) best = d;
  return best;
}

const parseTouches = (v: unknown): string[] => {
  try {
    const a = JSON.parse(String(v ?? '[]'));
    return Array.isArray(a) ? a.map(String) : [];
  } catch {
    return [];
  }
};

export type LaneMode = 'auto' | 'spec' | 'folders';
/** Up to this many top-level Spec sections, the Auto lanes are the entries themselves. */
export const FEW_SECTIONS = 3;
export const UNSORTED = 'Unsorted';

/**
 * A task's lane in each mode. Spec: its entry's top-level section. Auto: its entry when the project has few sections,
 * else the section. Folders: the folder its touches name. Work that implements no entry goes, in Auto and Spec, to the
 * Unsorted lane, split by folder.
 */
export function lanesOf(t: { entry: string; section: string; folder: string }, sections: number): Record<LaneMode, string> {
  const folder = t.folder || 'No folder';
  const unsorted = `${UNSORTED} · ${folder}`;
  const section = t.section || 'No section';
  return {
    auto: !t.entry ? unsorted : sections <= FEW_SECTIONS ? t.entry : section,
    spec: !t.entry ? unsorted : section,
    folders: folder,
  };
}

export type Slot = { lane: string; free: number };
/**
 * Where the Scheduled queue lands: in queue order, each task goes to the builder that frees first (after the tasks it
 * waits for), for `typical` ms. Returns task id -> [from, to, lane]. Blockers that are not projected (Waiting, Paused)
 * hold a task back only when they are projected themselves.
 */
export function projectQueue(queue: { id: string; waits: string[] }[], slots: Slot[], typical: number, ends: Map<string, number>): Map<string, [number, number, string]> {
  const out = new Map<string, [number, number, string]>();
  const free = slots.map((s) => ({ ...s }));
  for (const t of queue) {
    free.sort((a, b) => a.free - b.free);
    const slot = free[0];
    const after = Math.max(slot.free, ...t.waits.map((w) => ends.get(w) ?? 0));
    const to = after + typical;
    out.set(t.id, [after, to, slot.lane]);
    ends.set(t.id, to);
    slot.free = to;
  }
  return out;
}

const DAY = 24 * 3600_000;

const doneWhenCount = (t: Row) => {
  const items = doneWhenItems(t.description);
  const ticks = doneWhenTicks(t).filter((n) => n >= 1 && n <= items.length);
  return { total: items.length, ticked: t.state === 'done' ? items.length : ticks.length };
};
const DEFAULT_TYPICAL = 3600_000;
const OPEN = "('planning', 'waiting', 'scheduled', 'active', 'paused')";

export type TimelineTask = {
  id: string;
  title: string;
  state: string;
  lane: string;
  section: string;
  /** The first Spec entry it implements ('' for none) and the folder its touches name. */
  entry: string;
  folder: string;
  lanes: Record<LaneMode, string>;
  start: number;
  end: number | null;
  segments: Seg[];
  line: StatePiece[];
  waits_for: string[];
  work_ms: number | null;
  ship_ms: number | null;
  projected: { from: number; to: number } | null;
  /** Every entry it implements, with its top-level section (for the "also in" links). */
  entries: { title: string; section: string }[];
  /** Its latest preview small enough for a tile (an image, compare, guide or chart), else null. */
  thumb: Row | null;
  /** How many previews small enough for the popover's strip it has (at most 6; the strip loads them: timelineTaskDetail). */
  previews_n: number;
  /** Who drives it and its status summary (first lines), for the popover. */
  driver: string;
  summary: string;
  /** The discussion it came from, and the other project that asked for it (a cross-project thread). */
  discussion: string | null;
  asked_by: string | null;
  /** What it waits on the user for: its oldest open request, '' when nothing (in any state: a done task's too). */
  needs: string;
  /** How many requests are open on it. */
  needs_count: number;
  /** Not a task: a discussion or a request holder ("Requests from …") with requests open, in the Needs you lane. */
  home?: 'discussion' | 'holder';
  /** Its current line while Active (worklist item or status summary). */
  now: string;
  done_when: { total: number; ticked: number };
  /** 1 to 5, higher first: which tiles a crowded lane keeps stacked. */
  importance: number;
};

/** Decisions as markers: the one place the timeline reads them from (title, text, date, Spec entry, source task or discussion). */
function decisionMarkers(projectId: string, from: number, to: number): Marker[] {
  const out: Marker[] = [];
  for (const r of all("SELECT j.id, j.title, j.ts, j.task_id, substr(j.body, 1, 2000) AS body, t.kind AS tkind, j.doc_id, d.title AS doc_title FROM journal j LEFT JOIN tasks t ON t.id = j.task_id LEFT JOIN docs d ON d.id = j.doc_id WHERE j.project_id = ? AND j.kind = 'decision' AND j.ts >= ? AND j.ts <= ?", projectId, from, to))
    out.push({ kind: 'decision', id: `j${r.id}`, at: Number(r.ts), title: String(r.title), task_id: r.task_id ?? null, body: String(r.body ?? ''), in_discussion: r.tkind === 'discussion', ...(r.doc_id && r.doc_title ? { doc_id: String(r.doc_id), doc_title: String(r.doc_title) } : {}) });
  return out;
}

/** Decisions, releases, reports, idea frames and other projects' requests, placed in time. */
/** A marker; a decision also carries the start of its body and whether its task_id is a discussion (for its popover and link). */
export type Marker = { kind: 'decision' | 'release' | 'report' | 'frame' | 'peer'; id: string; at: number; title: string; task_id: string | null; body?: string; in_discussion?: boolean; doc_id?: string; doc_title?: string };
/** A discussion that started tasks shown here. */
export type Thread = { id: string; title: string; tasks: string[] };
export type MetricChoice = { id: string; title: string; dashboard: string; caption: string; pinned: boolean; points: number };
export type MetricTrack = { id: string; title: string; dashboard: string; caption: string; unit: string; target: number | null; better: string; points: { at: number; value: number; task_id: string | null }[] };

/** A preview small enough to send for every tile: an image, a compare or guide (their JSON), a chart, else none. */
export function thumbOf(p: Row | undefined): Row | null {
  if (!p || !['image', 'compare', 'guide', 'chart'].includes(p.kind)) return null;
  return { id: p.id, project_id: p.project_id, kind: p.kind, title: p.title, caption: '', file: p.file, content: p.content, task_id: p.task_id, created_at: p.created_at };
}

const parseJson = (v: unknown): any => {
  try {
    return JSON.parse(String(v ?? 'null'));
  } catch {
    return null;
  }
};

/**
 * The project's number tiles a metric track can follow (pinned ones first, then by how many refreshes they have), and
 * the chosen one's points since `from` (the default: the first with at least two), each linked to the task that refreshed it.
 */
export function metricTrack(projectId: string, from: number, choice: string | null, to: number | null = null): { metrics: MetricChoice[]; metric: MetricTrack | null } {
  const metrics: MetricChoice[] = all(
    `SELECT t.id, t.title, t.caption, t.pinned, d.title AS dashboard, (SELECT COUNT(*) FROM tile_history h WHERE h.tile_id = t.id) AS n
     FROM tiles t JOIN dashboards d ON d.id = t.dashboard_id WHERE t.project_id = ? AND t.kind = 'number' ORDER BY d.position, t.position`,
    projectId,
  )
    .map((r) => ({ id: String(r.id), title: String(r.title), dashboard: String(r.dashboard), caption: String(r.caption ?? ''), pinned: Number(r.pinned) > 0, points: Number(r.n) }))
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || Number(b.points >= 2) - Number(a.points >= 2));
  const pick = metrics.find((m) => m.id === choice) ?? (choice === 'none' ? undefined : metrics.find((m) => m.points >= 2));
  if (!pick) return { metrics, metric: null };
  // Up to `to` (an older page of the timeline: before it), else to now.
  const rows = all('SELECT data, task_id, created_at FROM tile_history WHERE tile_id = ? AND created_at >= ? AND created_at < ? ORDER BY created_at, id', pick.id, from, to ?? Number.MAX_SAFE_INTEGER);
  // The point just before the window too, so the line starts at its left edge.
  const before = get('SELECT data, task_id, created_at FROM tile_history WHERE tile_id = ? AND created_at < ? ORDER BY created_at DESC, id DESC LIMIT 1', pick.id, from);
  let unit = '';
  let target: number | null = null;
  let better = '';
  const points: MetricTrack['points'] = [];
  for (const r of before ? [before, ...rows] : rows) {
    const d = parseJson(r.data);
    if (!d || typeof d.value !== 'number' || !Number.isFinite(d.value)) continue;
    unit = typeof d.unit === 'string' ? d.unit : unit;
    target = typeof d.target === 'number' ? d.target : target;
    better = typeof d.better === 'string' ? d.better : better;
    points.push({ at: Number(r.created_at), value: d.value, task_id: r.task_id ?? null });
  }
  return { metrics, metric: { id: pick.id, title: pick.title, dashboard: pick.dashboard, caption: pick.caption, unit, target, better, points } };
}

/** Decisions, releases, reports, idea frames and incoming cross-project threads between `from` and `to`. */
export function timelineMarkers(projectId: string, from: number, to: number): Marker[] {
  const out: Marker[] = [];
  out.push(...decisionMarkers(projectId, from, to));
  for (const r of all("SELECT id, version, COALESCE(ready_at, created_at) AS at, task_id FROM releases WHERE project_id = ? AND state != 'failed' AND COALESCE(ready_at, created_at) >= ? AND COALESCE(ready_at, created_at) <= ?", projectId, from, to))
    out.push({ kind: 'release', id: String(r.id), at: Number(r.at), title: String(r.version), task_id: r.task_id ?? null });
  for (const r of all('SELECT id, title, created_at, task_id FROM reports WHERE project_id = ? AND created_at >= ? AND created_at <= ?', projectId, from, to))
    out.push({ kind: 'report', id: String(r.id), at: Number(r.created_at), title: String(r.title), task_id: r.task_id ?? null });
  for (const r of all('SELECT id, name, created_at, discussion_id FROM idea_frames WHERE project_id = ? AND created_at >= ? AND created_at <= ?', projectId, from, to))
    out.push({ kind: 'frame', id: String(r.id), at: Number(r.created_at), title: String(r.name || 'Idea frame'), task_id: r.discussion_id ?? null });
  for (const r of all(
    'SELECT r.task_id, t.title, r.created_at, p.name FROM project_threads r JOIN tasks t ON t.id = r.task_id LEFT JOIN projects p ON p.id = r.peer_project_id WHERE r.project_id = ? AND r.started_here = 0 AND r.created_at >= ? AND r.created_at <= ?',
    projectId, from, to,
  ))
    out.push({ kind: 'peer', id: String(r.task_id), at: Number(r.created_at), title: `${r.name ?? 'Another project'}: ${r.title}`, task_id: String(r.task_id) });
  return out.sort((a, b) => a.at - b.at);
}

/** Local midnight in the IANA zone `tz` of the day `ts` falls in, `add` days on (UTC when the zone is unknown). */
export function zoneMidnight(ts: number, tz: string, add = 0): number {
  let f: Intl.DateTimeFormat;
  try {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz || 'UTC', hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
  } catch {
    f = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
  }
  const parts = (t: number) => Object.fromEntries(f.formatToParts(t).map((p) => [p.type, Number(p.value)]));
  // The zone's offset at `t`: its wall clock read as UTC, less `t`.
  const offset = (t: number) => {
    const p = parts(t);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second) - Math.floor(t / 1000) * 1000;
  };
  const p = parts(ts);
  const wall = Date.UTC(p.year, p.month - 1, p.day + add);
  const guess = wall - offset(wall);
  return wall - offset(guess);
}

export type TimelineStats = {
  /** The last 14 local days (their midnights) and the tasks done in each. */
  day_starts: number[];
  done_per_day: number[];
  /** The last 4 weeks (their first midnights) and the median work time and time to ship of the tasks done in each (null: none). */
  week_starts: number[];
  work_ms: (number | null)[];
  ship_ms: (number | null)[];
  /** How many tasks were in each state at the end of each of the 14 days (Done: finished within them). */
  flow: { done: number[]; active: number[]; scheduled: number[]; waiting: number[] };
};

type TaskRow = Row & { line: StatePiece[]; end: number | null; start: number };

/** Each row's state line from `at`'s point of view (from task_states, in one query): ended tasks to their finish, open ones to now. */
function withLines(rows: Row[], at: number): TaskRow[] {
  const states = new Map<string, Row[]>();
  if (rows.length)
    for (const r of all('SELECT task_id, from_state, state, at FROM task_states WHERE task_id IN (SELECT value FROM json_each(?)) ORDER BY task_id, at, id', JSON.stringify(rows.map((t) => t.id)))) {
      const list = states.get(r.task_id);
      if (list) list.push(r);
      else states.set(r.task_id, [r]);
    }
  return rows.map((t) => {
    const start = Number(t.became_task_at ?? t.created_at);
    const ended = (t.state === 'done' || t.state === 'dropped') && t.finished_at != null;
    const end = ended ? Number(t.finished_at) : at;
    let line = stateLine(states.get(t.id) ?? [], start, end);
    // No history recorded (older tasks): queued until it started, Active from then.
    if (!line.length) {
      const s = t.started_at != null ? Math.min(Math.max(Number(t.started_at), start), end) : null;
      const now0 = ended || t.state === 'active' ? 'active' : t.state;
      line = s != null ? ([['waiting', start, s], ['active', s, end]] as StatePiece[]).filter(([, a, b]) => b > a) : ([[now0, start, end]] as StatePiece[]);
    }
    return { ...t, line, start, end: ended ? end : null };
  });
}

const TASKS = "t.project_id = ? AND t.kind = 'task' AND t.merged_into IS NULL";
const ENDED = 'COALESCE(t.finished_at, t.updated_at)';

/** Typical Active wall time: the median of the project's last 40 finished tasks (an hour when there are none). */
function typicalMs(projectId: string, at: number): number {
  const rows = withLines(all(`SELECT t.* FROM tasks t WHERE ${TASKS} AND t.state = 'done' AND t.finished_at IS NOT NULL ORDER BY t.finished_at DESC LIMIT 40`, projectId), at);
  return Math.max(5 * 60_000, median(rows.map((t) => activeWall(t.line)).filter((x) => x > 0)) ?? DEFAULT_TYPICAL);
}

/**
 * The throughput and flow charts' numbers over the last two weeks (four for the weekly medians), in the user's time
 * zone `tz`, from every task of the project in that range: not from the page of tasks the timeline sent.
 */
export function timelineStats(projectId: string, at = now(), tz = 'UTC'): TimelineStats {
  const day_starts = Array.from({ length: 14 }, (_, i) => zoneMidnight(at, tz, i - 13));
  const dayEnds = day_starts.map((d) => zoneMidnight(d + 12 * 3600_000, tz, 1));
  const week_starts = Array.from({ length: 4 }, (_, i) => zoneMidnight(at, tz, 1 - 7 * (4 - i)));
  const since = Math.min(day_starts[0], week_starts[0]);
  const rows = withLines(all(`SELECT t.* FROM tasks t WHERE ${TASKS} AND (t.state IN ${OPEN} OR ${ENDED} >= ?)`, projectId, since), at);
  const times = doneTimes(projectId, rows);
  const done = rows.filter((t) => t.state === 'done' && t.end != null);
  const done_per_day = day_starts.map((d, i) => done.filter((t) => t.end! >= d && t.end! < dayEnds[i]).length);
  const inWeek = (w: number) => done.filter((t) => t.end! >= w && t.end! < w + 7 * DAY);
  const work_ms = week_starts.map((w) => median(inWeek(w).map((t) => times.get(t.id)?.workMs ?? NaN)));
  const ship_ms = week_starts.map((w) => median(inWeek(w).map((t) => times.get(t.id)?.shipMs ?? NaN)));
  const stateAt = (t: TaskRow, e: number): string | null => {
    if (e < t.start) return null;
    if (t.end != null && e >= t.end) return String(t.state);
    for (const [s, a, b] of t.line) if (e >= a && e < b) return s;
    const last = t.line[t.line.length - 1];
    return last && e >= last[2] ? last[0] : null;
  };
  const ends = dayEnds.map((d) => Math.min(d - 1, at));
  const count = (pick: (s: string | null, t: TaskRow) => boolean) => ends.map((e) => rows.filter((t) => pick(stateAt(t, e), t)).length);
  return {
    day_starts,
    done_per_day,
    week_starts,
    work_ms,
    ship_ms,
    flow: {
      done: count((s, t) => s === 'done' && t.end != null && t.end >= day_starts[0]),
      active: count((s) => s === 'active'),
      scheduled: count((s) => s === 'scheduled'),
      waiting: count((s) => s === 'waiting' || s === 'planning' || s === 'paused'),
    },
  };
}

/** The status summary as a tile's popover first shows it (the page loads the rest with the task's previews). */
const SUMMARY = 200;
const shortSummary = (s: unknown) => {
  const v = String(s ?? '').trim();
  return v.length > SUMMARY ? `${v.slice(0, SUMMARY - 1).trimEnd()}…` : v;
};
const THUMB_KINDS = "('image','compare','guide','chart')";

/** What a timeline tile loads when it is opened: its latest previews (newest first, at most 6) and its status summary. */
export function timelineTaskDetail(projectId: string, taskId: string): { id: string; previews: Row[]; summary: string } | null {
  const t = get("SELECT id, status_summary FROM tasks WHERE id = ? AND project_id = ?", taskId, projectId);
  if (!t) return null;
  const previews = all(
    `SELECT id, project_id, task_id, kind, title, file, CASE WHEN kind IN ('chart','compare','guide') THEN content END AS content, created_at FROM previews WHERE project_id = ? AND task_id = ? AND kind IN ${THUMB_KINDS} ORDER BY created_at DESC LIMIT 6`,
    projectId, taskId,
  );
  return { id: String(t.id), previews: previews.map(thumbOf).filter((p): p is Row => !!p), summary: String(t.status_summary ?? '').trim().slice(0, 300) };
}

/**
 * The project's timeline (web/src/timeline.tsx), a page at a time.
 *
 * First page (no `before`): tasks that ended in the last `days`, every open one and every one with a request open on
 * the user, the Needs you items, markers since then, the projection, the charts' numbers (timelineStats, over the whole
 * range) and a `version` that changes when any of it may have.
 *
 * Older page (`before`, a time: the `from` of what the page has): the tasks that ended in the `days` before it (open
 * ones and those with a request open are on the first page only), their threads and markers, and the metric's points
 * then. Pages split by time, so asking for each in turn gives every task once.
 */
export function projectTimeline(projectId: string, days = 28, at = now(), metricChoice: string | null = null, opts: { before?: number | null; tz?: string } = {}) {
  const older = opts.before != null && Number.isFinite(opts.before);
  const to = older ? Math.min(Number(opts.before), at) : at;
  const from = to - days * DAY;
  // Open requests by the page that shows them (reqstate.ts: the global Home's list): every task with one is on the
  // first page whatever its state or age, and discussions and holders with one come as items of their own.
  const asks = new Map<string, { title: string; at: number; n: number }>();
  for (const r of openRequestRows({ projectId })) {
    if (!r.home_id) continue;
    const a = asks.get(r.home_id);
    if (!a || Number(r.created_at) < a.at) asks.set(r.home_id, { title: String(r.title), at: Number(r.created_at), n: (a?.n ?? 0) + 1 });
    else a.n++;
  }
  const asked = [...asks.keys()];
  const order = QUEUE_ORDER.replace(/\b(importance|position|created_at)\b/g, 't.$1');
  const rows = older
    ? all(
        `SELECT t.*, a.name AS driver_name FROM tasks t LEFT JOIN agents a ON a.id = t.driver_agent_id
         WHERE ${TASKS} AND t.state NOT IN ${OPEN} AND ${ENDED} >= ? AND ${ENDED} < ? AND t.id NOT IN (SELECT value FROM json_each(?)) ${order}`,
        projectId, from, to, JSON.stringify(asked),
      )
    : all(
        `SELECT t.*, a.name AS driver_name FROM tasks t LEFT JOIN agents a ON a.id = t.driver_agent_id
         WHERE ${TASKS} AND (t.state IN ${OPEN} OR ${ENDED} >= ? OR t.id IN (SELECT value FROM json_each(?))) ${order}`,
        projectId, from, JSON.stringify(asked),
      );
  const lined = withLines(rows, at);
  const ids = JSON.stringify(rows.map((r) => r.id));
  const groupBy = (q: string, ...args: unknown[]) => {
    const m = new Map<string, Row[]>();
    for (const r of all(q, ...args)) {
      const list = m.get(r.task_id);
      if (list) list.push(r);
      else m.set(r.task_id, [r]);
    }
    return m;
  };
  const IDS = '(SELECT value FROM json_each(?))';
  const waitsBy = groupBy(
    `SELECT task_id, created_at, COALESCE(answered_at, ?) AS done_at FROM inbox WHERE project_id = ? AND task_id IN ${IDS} AND kind IN ('question', 'action', 'permission', 'agent_error') AND status != 'held' AND (decided_by IS NULL OR decided_by = 'user')`,
    at, projectId, ids,
  );
  const waitsFor = groupBy(`SELECT task_id, waits_for FROM task_waits WHERE task_id IN ${IDS} ORDER BY created_at, rowid`, ids);
  // The top-level Spec section of the first entry each task implements.
  const tree = sectionTree(projectId);
  const sectionOf = new Map<string, string>();
  const entryOf = new Map<string, string>();
  const entriesOf = new Map<string, { title: string; section: string }[]>();
  for (const r of all(`SELECT l.task_id, d.title, d.section_id FROM doc_links l JOIN docs d ON d.id = l.doc_id WHERE l.relation = 'implements' AND l.task_id IN ${IDS} ORDER BY l.id`, ids)) {
    if (!entryOf.has(r.task_id)) entryOf.set(r.task_id, String(r.title ?? ''));
    const top = r.section_id ? pathNames(tree, r.section_id)[0] ?? '' : '';
    entriesOf.set(r.task_id, [...(entriesOf.get(r.task_id) ?? []), { title: String(r.title ?? ''), section: top }]);
    if (!sectionOf.has(r.task_id) && top) sectionOf.set(r.task_id, top);
  }

  // Each task's latest preview small enough for a tile and how many it has (up to the 6 its popover shows: it loads
  // them with timelineTaskDetail), the discussion each came from, cross-project asks, open requests and running lines.
  const idSet = new Set(rows.map((r) => String(r.id)));
  const thumbs = new Map<string, { p: Row; n: number }>();
  for (const p of all(
    `SELECT p.id, p.project_id, p.task_id, p.kind, p.title, p.file, CASE WHEN p.kind IN ('chart','compare','guide') THEN p.content END AS content, p.created_at, x.n
     FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY task_id ORDER BY created_at DESC) AS rn, COUNT(*) OVER (PARTITION BY task_id) AS n
           FROM previews WHERE project_id = ? AND task_id IN ${IDS} AND kind IN ${THUMB_KINDS}) x
     JOIN previews p ON p.id = x.id WHERE x.rn = 1`,
    projectId, ids,
  ))
    thumbs.set(String(p.task_id), { p, n: Math.min(6, Number(p.n)) });
  const discussionOf = new Map<string, string>();
  const threads = new Map<string, Thread>();
  for (const r of all(`SELECT l.discussion_id, l.task_id, d.title FROM discussion_tasks l JOIN tasks d ON d.id = l.discussion_id WHERE l.task_id IN ${IDS} ORDER BY l.created_at, l.rowid`, ids)) {
    if (discussionOf.has(r.task_id)) continue;
    discussionOf.set(r.task_id, r.discussion_id);
    const th = threads.get(r.discussion_id) ?? { id: String(r.discussion_id), title: String(r.title), tasks: [] };
    th.tasks.push(String(r.task_id));
    threads.set(r.discussion_id, th);
  }
  const peers = new Map<string, string>(
    all("SELECT r.task_id, p.name FROM project_threads r LEFT JOIN projects p ON p.id = r.peer_project_id WHERE r.project_id = ? AND r.started_here = 0", projectId).map((r) => [String(r.task_id), String(r.name ?? 'another project')]),
  );
  const doing = new Map<string, string>();
  for (const r of all(`SELECT c.task_id, c.text FROM checklist c JOIN tasks t ON t.id = c.task_id AND t.driver_agent_id = c.agent_id WHERE c.task_id IN ${IDS} AND c.state = 'doing' AND t.state = 'active' ORDER BY c.sort`, ids))
    if (!doing.has(r.task_id)) doing.set(r.task_id, String(r.text));
  const times = doneTimes(projectId, rows);

  const tasks: TimelineTask[] = lined.map((t) => {
    const tm = times.get(t.id);
    const th = thumbs.get(t.id);
    return {
      id: t.id,
      title: t.title,
      state: t.state,
      importance: Number(t.importance ?? 3),
      lane: t.driver_name ? String(t.driver_name) : '',
      section: sectionOf.get(t.id) ?? '',
      entry: entryOf.get(t.id) ?? '',
      folder: folderOf(parseTouches(t.touches)),
      lanes: { auto: '', spec: '', folders: '' },
      start: t.start,
      end: t.end,
      segments: barSegments(t.line, (waitsBy.get(t.id) ?? []).map((r): Span => [Number(r.created_at), Number(r.done_at)])),
      line: t.line,
      waits_for: (waitsFor.get(t.id) ?? []).map((r) => String(r.waits_for)),
      work_ms: tm?.workMs ?? null,
      ship_ms: tm?.shipMs ?? null,
      projected: null,
      entries: entriesOf.get(t.id) ?? [],
      thumb: thumbOf(th?.p),
      previews_n: th?.n ?? 0,
      driver: t.driver_name ? String(t.driver_name) : '',
      summary: shortSummary(t.status_summary),
      discussion: discussionOf.get(t.id) ?? null,
      asked_by: peers.get(t.id) ?? peers.get(discussionOf.get(t.id) ?? '') ?? null,
      needs: asks.get(t.id)?.title ?? '',
      needs_count: asks.get(t.id)?.n ?? 0,
      now: t.state === 'active' ? (doing.get(t.id) ?? String(t.status_summary ?? '').split('\n')[0].trim()).slice(0, 140) : '',
      done_when: doneWhenCount(t),
    };
  });
  // How many top-level Spec sections the project has: the Auto lanes go by entry when there are few.
  const sections = (tree.kids.get(null) ?? []).length;
  for (const t of tasks) t.lanes = lanesOf(t, sections);
  const markers = timelineMarkers(projectId, from, to).filter((m) => !older || m.at < to);
  const { metrics, metric } = metricTrack(projectId, from, metricChoice, older ? to : null);
  if (older) return { now: at, from, to, days, before: to, tasks, threads: [...threads.values()], markers, metric };

  const typical = typicalMs(projectId, at);
  // Active tasks run to their typical length (at least a little past now); builders free then.
  const ends = new Map<string, number>();
  const slots: Slot[] = [];
  for (const t of tasks.filter((x) => x.state === 'active')) {
    const firstActive = t.line.find(([s]) => s === 'active')?.[1] ?? t.start;
    const end = Math.max(firstActive + typical, at + 15 * 60_000);
    t.projected = { from: at, to: end };
    ends.set(t.id, end);
    if (/^builder/i.test(t.lane)) slots.push({ lane: t.lane || 'Builder', free: end });
  }
  if (!slots.length) slots.push({ lane: 'Builder', free: at });
  const queue = tasks.filter((t) => t.state === 'scheduled');
  const proj = projectQueue(queue.map((t) => ({ id: t.id, waits: t.waits_for })), slots, typical, ends);
  for (const t of queue) {
    const p = proj.get(t.id);
    if (!p) continue;
    t.projected = { from: p[0], to: p[1] };
    if (!t.lane) t.lane = p[2];
  }
  // Discussions and holders with requests open on the user: one item each in the Needs you lane, from its oldest open
  // request to now.
  const homes = asked.filter((id) => !idSet.has(id));
  for (const d of homes.length ? all(`SELECT id, title, state, system_thread, requests_agent_id, inbox_archive FROM tasks WHERE project_id = ? AND id IN ${IDS}`, projectId, JSON.stringify(homes)) : []) {
    const a = asks.get(d.id)!;
    const holder = d.system_thread === 'helm' || d.requests_agent_id != null || !!d.inbox_archive;
    const lane = 'Needs you';
    tasks.push({
      id: d.id, title: String(d.title), state: String(d.state), importance: 5, lane, section: '', entry: '', folder: '',
      lanes: { auto: lane, spec: lane, folders: lane }, start: a.at, end: null, segments: [{ kind: 'you', from: a.at, to: at }], line: [], waits_for: [],
      work_ms: null, ship_ms: null, projected: null, entries: [], thumb: null, previews_n: 0, driver: '', summary: '', discussion: null, asked_by: peers.get(d.id) ?? null,
      needs: a.title, needs_count: a.n, now: '', done_when: { total: 0, ticked: 0 }, home: holder ? 'holder' : 'discussion',
    });
  }
  // Changes when anything the page shows may have: a task, a preview, a marker, a request.
  const v = get('SELECT MAX(updated_at) AS u, COUNT(*) AS n FROM tasks WHERE project_id = ?', projectId);
  const pv = get('SELECT MAX(created_at) AS p FROM previews WHERE project_id = ?', projectId);
  const version = [v?.u ?? 0, v?.n ?? 0, pv?.p ?? 0, markers.length ? markers[markers.length - 1].at : 0, markers.length, [...asks.values()].reduce((n, a) => n + a.n, 0)].join('.');
  return {
    now: at, from, to, days, before: null, version, typical_ms: typical, sections, tasks, threads: [...threads.values()], markers, metrics, metric,
    stats: timelineStats(projectId, at, opts.tz || 'UTC'),
  };
}
