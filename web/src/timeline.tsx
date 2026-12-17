import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { MouseEvent as RMouseEvent, PointerEvent as RPointerEvent, ReactNode } from 'react';
import { api, useLive } from './api';
import type { Preview, ProjectState, QueuedJob, RunningCommand } from './api';
import { TaskJobs, isJob, jobLine } from './jobs';
import { Chart, Chips, Empty, href, openPreview } from './ui';
import { PreviewThumb, hasThumb } from './preview';
import { stateLabel } from './refs';
import { STEP, fitView, foldBand, foldHour, foldX, laneGroups, laneOrderByActivity, openView, quietGaps, quietLabel, stackRows, tween, clampScroll, earlierDays, isDrag, isPinchWheel, pinch, presetAt, readScale, shiftForEarlier, wheelFactor, zoomAt } from './tlzoom';
import type { Fold, Geo, View } from './tlzoom';
import { absorb, mergedPages, newPages } from './tlpages';
import type { Pages } from './tlpages';
import { axisTicks, dateOnly, dateTime, midnight, sameDay, timeOfDay, weekdayDate } from './time';

/**
 * The timeline on the project Home (#/p/{id}), with its Map view (#/p/{id}/overview/map: the Project map canvas,
 * ideas.tsx MapCanvas). The Timeline (server/timeline.ts) on a wide screen: lanes (Auto, Spec or Folders) of task tiles
 * over time, each over its last active span with its latest picture and a state bar, earlier spans joined by dashes;
 * up to three overlapping tasks stacked by importance, the rest in +N groups; a metric track (a number tile) along the top; decisions, releases,
 * reports, idea frames, discussion threads and other projects' requests as markers. Tapping a tile keeps what is
 * related bright, draws the links and opens a popover. On a phone time runs down instead, newest first. The throughput
 * and flow charts sit below.
 */

type SegKind = 'queued' | 'active' | 'you';
type TLTask = {
  id: string;
  title: string;
  state: string;
  lane: string;
  section: string;
  entry: string;
  folder: string;
  lanes: Record<Group, string>;
  start: number;
  end: number | null;
  segments: { kind: SegKind; from: number; to: number }[];
  line: [string, number, number][];
  waits_for: string[];
  work_ms: number | null;
  ship_ms: number | null;
  projected: { from: number; to: number } | null;
  entries: { title: string; section: string }[];
  thumb: Preview | null;
  /** How many previews it has for the popover strip (at most 6): they load when it is opened (useDetail). */
  previews_n: number;
  driver: string;
  summary: string;
  discussion: string | null;
  asked_by: string | null;
  /** Its oldest open request ('' for none) and how many are open: such an item is marked Needs you and always shown. */
  needs: string;
  needs_count?: number;
  /** Not a task: a discussion or a request holder with requests open (server/timeline.ts), in the Needs you lane. */
  home?: 'discussion' | 'holder';
  now: string;
  done_when: { total: number; ticked: number };
  importance: number;
};
type Marker = { kind: 'decision' | 'release' | 'report' | 'frame' | 'peer'; id: string; at: number; title: string; task_id: string | null; body?: string; in_discussion?: boolean; doc_id?: string; doc_title?: string };
type Thread = { id: string; title: string; tasks: string[] };
type MetricChoice = { id: string; title: string; dashboard: string; caption: string; pinned: boolean; points: number };
type MetricTrack = { id: string; title: string; dashboard: string; caption: string; unit: string; target: number | null; better: string; points: { at: number; value: number; task_id: string | null }[] };
/** The throughput and flow charts' numbers, over every task of the range (server/timeline.ts timelineStats). */
type TLStats = {
  day_starts: number[];
  done_per_day: number[];
  week_starts: number[];
  work_ms: (number | null)[];
  ship_ms: (number | null)[];
  flow: { done: number[]; active: number[]; scheduled: number[]; waiting: number[] };
};
/** The first page and what is loaded before it, as one (tlpages.ts); `from` is the earliest time loaded. */
type TLData = { now: number; from: number; days: number; version: string; typical_ms: number; sections: number; tasks: TLTask[]; threads: Thread[]; markers: Marker[]; metrics: MetricChoice[]; metric: MetricTrack | null; stats: TLStats };
type TLPageData = { from: number; tasks: TLTask[]; markers: Marker[]; threads: Thread[]; metric: MetricTrack | null };
/** An opened tile's previews and status summary (GET /api/projects/:id/timeline/tasks/:task). */
type TLDetail = { id: string; previews: Preview[]; summary: string };

const MIN = 60_000;
const HOUR = 3600_000;
const DAY = 24 * HOUR;

type Zoom = 'day' | 'd3' | 'week' | 'month';
type Group = 'auto' | 'spec' | 'folders';
const GROUP_KEY = 'helm.timeline.lanes';
const VIEW_KEY = 'helm.timeline.view';
const ZOOM_KEY = 'helm.timeline.zoom';
const metricKey = (pid: string) => `helm.timeline.metric.${pid}`;
/** How far back each zoom looks, and its scale. */
const ZOOM: Record<Zoom, { label: string; back: number; pxPerHour: number; step: 'hour' | 'day' }> = {
  day: { label: 'Day', back: DAY, pxPerHour: 64, step: 'hour' },
  d3: { label: '3 days', back: 3 * DAY, pxPerHour: 18, step: 'day' },
  week: { label: 'Week', back: 7 * DAY, pxPerHour: 7, step: 'day' },
  month: { label: 'Month', back: 30 * DAY, pxPerHour: 1.6, step: 'day' },
};
const ZOOMS = Object.keys(ZOOM) as Zoom[];

// Desktop geometry, in px.
const AXIS = 46;
const METRIC = 72;
const CARD_H = 50;
const ROW_GAP = 8;
const LANE_PAD = 10;
const BRACKET = 24;
const CARD_MIN = 150;
const GAP = 8;
const BUNDLE_W = 64;
/** The Older row: lanes with nothing in 7 days, folded into one. */
const OLDER_H = 40;
/** The lanes view opens on this many hours up to now, now this many px from the right edge. */
const OPEN_HOURS = 24;
const OPEN_RIGHT = CARD_MIN + 24;
/** A lane stacks at most this many tiles where they overlap; the rest fold into +N groups below them. */
const MAX_ROWS = 3;
const MARK_H = 22;
/** Marks get their words while they fit in this many rows; past that they are icons (words on hover). */
const MARK_ROWS = 2;

const hours = (ms: number) => Math.round((ms / HOUR) * 10) / 10;
const dur = (ms: number) => (ms < HOUR ? `${Math.max(1, Math.round(ms / MIN))} min` : `${hours(ms)} h`);
const isOpen = (t: TLTask) => t.state !== 'done' && t.state !== 'dropped';

type Tone = 'done' | 'dropped' | 'you' | 'run' | 'sched' | 'idle';
/** What a task is now: done, dropped, waiting on the user, running, scheduled, or otherwise idle. */
function toneOf(t: TLTask): Tone {
  if (t.needs) return 'you';
  if (t.state === 'done') return 'done';
  if (t.state === 'dropped') return 'dropped';
  if (t.needs || t.state === 'planning' || t.state === 'paused' || (t.state === 'active' && t.segments[t.segments.length - 1]?.kind === 'you')) return 'you';
  if (t.state === 'active') return 'run';
  if (t.state === 'scheduled') return 'sched';
  return 'idle';
}

/** Its spans of work (active or waiting on the user), joining those less than `join` ms apart; the projection when none. */
function spansOf(t: TLTask, join: number): [number, number][] {
  const out: [number, number][] = [];
  for (const g of t.segments) {
    if (g.kind === 'queued') continue;
    const last = out[out.length - 1];
    if (last && g.from - last[1] <= join) last[1] = Math.max(last[1], g.to);
    else out.push([g.from, g.to]);
  }
  if (!out.length && t.projected) out.push([t.projected.from, t.projected.to]);
  return out;
}
const workMs = (t: TLTask) => t.segments.filter((g) => g.kind !== 'queued').reduce((n, g) => n + g.to - g.from, 0);

/** What a tile's second line says. */
function subLine(t: TLTask, spans: number, now: number): string {
  const tone = toneOf(t);
  const sp = spansOf(t, 20 * MIN);
  const since = sp.length ? sp[sp.length - 1][0] : t.start;
  if (tone === 'done') return `✓ ${t.end ? `${timeOfDay(t.end)} · ` : ''}${dur(t.work_ms ?? workMs(t))}${spans > 1 ? ` · ${spans} spans` : ''}`;
  if (tone === 'dropped') return t.end ? `dropped · ${timeOfDay(t.end)}` : 'dropped';
  if (t.needs) return `Needs you · ${t.needs}${(t.needs_count ?? 1) > 1 ? ` · +${t.needs_count! - 1} more` : ''} · ${dur(Math.max(0, now - since))}`;
  if (tone === 'you') return `waits on you since ${timeOfDay(since)} · ${dur(Math.max(0, now - since))}${t.needs ? ` · ${t.needs}` : ''}`;
  if (tone === 'run') return `started ${timeOfDay(since)} · ${dur(Math.max(0, now - since))}${t.now ? ` · ${t.now}` : ''}`;
  if (tone === 'sched') return t.projected ? `scheduled · ${timeOfDay(t.projected.from)}` : `scheduled · since ${timeOfDay(t.start)}`;
  return `${t.state} · since ${timeOfDay(t.start)}`;
}

/** Which tasks belong in the window: anything that worked or finished in it, what runs or waits on the user, the projected queue. */
function shownIn(t: TLTask, start: number): boolean {
  // An open request keeps it in every view, whatever its state or age (pinned to now: layoutLanes, phoneDays).
  if (t.needs) return true;
  if (t.end != null) return t.end >= start;
  const tone = toneOf(t);
  return tone === 'run' || tone === 'you' || (tone === 'sched' && !!t.projected) || t.segments.some((g) => g.kind !== 'queued');
}

/** A tile's page: the task's, or the discussion's or holder's for a Needs you item. */
const itemHref = (pid: string, t: TLTask) => href('p', pid, t.home ? 'discussions' : 'tasks', t.id);

/** Other tasks tied to this one: waits-for either way, and the tasks its discussion also started. */
function relatedOf(t: TLTask, tasks: TLTask[]): Set<string> {
  const s = new Set<string>([t.id, ...t.waits_for]);
  for (const o of tasks) if (o.waits_for.includes(t.id) || (t.discussion && o.discussion === t.discussion)) s.add(o.id);
  return s;
}

/** The lane an entry a task implements stands for in a lane mode (the "also in" links). */
function entryLane(e: { title: string; section: string }, group: Group, sections: number): string | null {
  if (group === 'folders') return null;
  if (group === 'auto' && sections <= 3) return e.title;
  return e.section || null;
}

function useWide(min: number) {
  const [wide, setWide] = useState(() => window.matchMedia(`(min-width: ${min}px)`).matches);
  useEffect(() => {
    const mq = window.matchMedia(`(min-width: ${min}px)`);
    const on = () => setWide(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, [min]);
  return wide;
}

/** Throughput and flow over the last two weeks: the server counts them over every task (the page holds only what is loaded). */
function Throughput({ data }: { data: TLData }) {
  const st = data.stats;
  const perDay = st.done_per_day;
  const weeks = st.week_starts;
  const workMsW = st.work_ms.map((v) => v ?? NaN);
  const shipMs = st.ship_ms.map((v) => v ?? NaN);
  const inMin = Math.max(0, ...[...workMsW, ...shipMs].filter(Number.isFinite)) < 2 * HOUR;
  const unitOf = (ms: number) => (inMin ? Math.round(ms / 60_000) : hours(ms));
  const flow = [
    { name: 'Done', values: st.flow.done },
    { name: 'Active', values: st.flow.active },
    { name: 'Scheduled', values: st.flow.scheduled },
    { name: 'Waiting', values: st.flow.waiting },
  ];
  const dayLabels = st.day_starts.map((d) => dateOnly(d));
  return (
    <div className="tl-charts">
      <section className="tl-chart">
        <h3>Done per day</h3>
        <Chart spec={{ type: 'bar', labels: dayLabels, series: [{ name: 'Done', values: perDay }], unit: 'tasks', title: 'Tasks done per day' }} width={420} height={170} table={false} />
      </section>
      <section className="tl-chart">
        <h3>Median per week, {inMin ? 'minutes' : 'hours'}</h3>
        <Chart spec={{ type: 'line', labels: weeks.map((w) => `wk of ${dateOnly(w)}`), series: [{ name: 'Work time', values: workMsW.map(unitOf) }, { name: 'To ship', values: shipMs.map(unitOf) }], unit: inMin ? 'min' : 'h', title: 'Median work time and time to ship per week' }} width={420} height={170} table={false} />
      </section>
      <section className="tl-chart">
        <h3>Flow</h3>
        <Chart spec={{ type: 'area', labels: dayLabels, series: flow, unit: 'tasks', title: 'Cumulative flow: waiting, scheduled, active, done' }} width={420} height={170} table={false} />
      </section>
    </div>
  );
}

// ---------- Desktop layout (pure) ----------

type CardItem = { kind: 'card'; id: string; t: TLTask; x1: number; x2: number; left: number; pre: [number, number][]; spans: number; row: number };
type MarkItem = { kind: 'mark'; id: string; m: Marker; x1: number; x2: number; left: number; row: number; icon?: boolean };
type BundleItem = { kind: 'bundle'; id: string; tasks: TLTask[]; x1: number; x2: number; left: number; row: number };
type Item = CardItem | BundleItem | MarkItem;
type AxisMarker = Marker & { x: number; w: number; tip: string };
type Bracket = { id: string; th: Thread; n: number; x1: number; x2: number; left: number; row: number };
type LaneBox = { name: string; sub: string; unsorted: boolean; top: number; height: number; items: Item[]; brackets: Bracket[]; bracketRows: number; rows: number; count: number };

/** When a task last did anything, for ordering lanes: its end; null (now) while it runs or waits on the user; else its last span of work, or when it was made. An open task nobody touched for weeks is not recent. */
function lastActivity(t: TLTask): number | null {
  if (t.end != null) return t.end;
  const tone = toneOf(t);
  if (tone === 'run' || tone === 'you') return null;
  const worked = t.segments.filter((g) => g.kind !== 'queued');
  return worked.length ? worked[worked.length - 1].to : t.start;
}

/** First-fit rows by left edge; returns how many rows it took. */
function pack(items: { left: number; x2: number; row: number }[]): number {
  const rows: number[] = [];
  for (const it of [...items].sort((a, b) => a.left - b.left)) {
    let r = rows.findIndex((right) => right + GAP <= it.left);
    if (r < 0) {
      r = rows.length;
      rows.push(0);
    }
    rows[r] = it.x2;
    it.row = r;
  }
  return rows.length;
}

/**
 * Lay out the lanes: each task a tile over its last span (at least CARD_MIN wide) with earlier spans before it; where
 * tiles overlap, at most MAX_ROWS stack (the most important, then the most recent) and the rest fold into +N groups in a
 * row below them (tlzoom.ts stackRows); decisions and other projects' requests as marks in their task's
 * lane, threads that started two or more tasks as brackets above them; then rows packed so nothing overlaps. Lanes
 * running work come first, then by last activity; those idle for 7 days fold into one Older row (`older`), laid out
 * below it only when `showOlder`.
 */
export function layoutLanes(tasks: TLTask[], markers: Marker[], threads: Thread[], laneOf: (t: TLTask) => string, laneKind: string, x: (ts: number) => number, now: number, pxPerHour: number, top0: number, showOlder = false) {
  const join = (12 / pxPerHour) * HOUR;
  const byLane = new Map<string, Item[]>();
  const add = (lane: string, it: Item) => byLane.set(lane, [...(byLane.get(lane) ?? []), it]);
  const counts = new Map<string, number>();
  for (const t of tasks) {
    const lane = laneOf(t);
    counts.set(lane, (counts.get(lane) ?? 0) + 1);
    const spans = spansOf(t, join).map(([a, b]) => [x(a), x(b)] as [number, number]);
    if (!spans.length) {
      const at = x(t.end ?? now);
      spans.push([at, at]);
    }
    const first = spans[0][0];
    let [la, lb] = spans[spans.length - 1];
    let pre = spans.slice(0, -1);
    // A finished task with a request still open is pinned to now, its work drawn as earlier spans, so it stays in view.
    if (t.needs && !isOpen(t) && lb < x(now)) {
      pre = spans;
      la = Math.max(lb, x(now) - CARD_MIN);
      lb = x(now);
    }
    const right = isOpen(t) && toneOf(t) !== 'sched' ? Math.max(lb, x(now)) : lb;
    add(lane, { kind: 'card', id: t.id, t, x1: la, x2: Math.max(right, la + CARD_MIN), left: first, pre, spans: spans.length, row: 0 });
  }
  const taskLane = new Map(tasks.map((t) => [t.id, laneOf(t)]));
  const axisMarks: Marker[] = [];
  for (const m of markers) {
    const lane = (m.kind === 'decision' || m.kind === 'peer') && m.task_id ? taskLane.get(m.task_id) : undefined;
    if (!lane) {
      axisMarks.push(m);
      continue;
    }
    const a = x(m.at) - 7;
    add(lane, { kind: 'mark', id: `m:${m.id}`, m, x1: a, x2: a + Math.min(220, 26 + 6.6 * m.title.length), left: a, row: 0 });
  }

  // On the axis, icons closer than their width share one; a release keeps its words and the room they take.
  const axis: AxisMarker[] = [];
  for (const m of axisMarks) {
    const w = m.kind === 'report' ? 4 : m.kind === 'release' ? 24 + 7 * m.title.length : 14;
    const at = x(m.at);
    const tip = `${m.kind === 'release' ? `Release ${m.title}` : m.title}, ${dateTime(m.at)}`;
    const prev = m.kind === 'report' ? undefined : [...axis].reverse().find((p) => p.kind !== 'report');
    if (prev && at < prev.x + prev.w + 2 && (m.kind !== 'release' || prev.kind === 'release')) {
      prev.tip += `\n${tip}`;
      continue;
    }
    // A release over icons takes their place, and their names into its tooltip.
    const under = m.kind === 'release' ? axis.filter((p) => p.kind !== 'report' && p.kind !== 'release' && p.x + p.w + 2 > at) : [];
    for (const u of under) axis.splice(axis.indexOf(u), 1);
    axis.push({ ...m, x: at, w, tip: [tip, ...under.map((u) => u.tip)].join('\n') });
  }
  const lanes: LaneBox[] = [];
  let top = top0;
  // A lane with an open request is never folded into Older.
  const groups = laneGroups(tasks.map((t) => ({ lane: laneOf(t), end: lastActivity(t), active: t.state === 'active' || !!t.needs })), now);
  const oldNames = groups.older.filter((n) => byLane.has(n));
  let older: { top: number; names: string[] } | null = null;
  for (const name of [...groups.recent, ...groups.older].filter((n) => byLane.has(n))) {
    if (!older && oldNames.includes(name)) {
      older = { top, names: oldNames };
      top += OLDER_H;
      if (!showOlder) break;
    }
    const items = byLane.get(name)!;
    const marks = items.filter((i): i is MarkItem => i.kind === 'mark');
    const cards = items.filter((i): i is CardItem => i.kind === 'card');
    // Tiles with an open request stack first, never folded into a +N group.
    const st = stackRows(cards.map((c) => ({ id: c.id, left: c.left, x2: c.x2, importance: (c.t.importance ?? 3) + (c.t.needs ? 10 : 0), recent: c.t.end ?? now })), MAX_ROWS, GAP, BUNDLE_W);
    for (const c of cards) c.row = st.rows.get(c.id) ?? -1;
    for (const g of st.groups) {
      const ts = g.ids.map((id) => cards.find((c) => c.id === id)!.t).sort((p, q) => (q.end ?? now) - (p.end ?? now));
      items.push({ kind: 'bundle', id: `b:${name}:${g.ids[0]}`, tasks: ts, x1: g.x1, x2: g.x1 + BUNDLE_W, left: g.x1, row: st.used });
    }
    for (let i = items.length - 1; i >= 0; i--) if (items[i].kind === 'card' && items[i].row < 0) items.splice(i, 1);
    const rows = st.used + (st.groups.length ? 1 : 0);
    let markRows = pack(marks);
    if (markRows > MARK_ROWS) {
      // Too many to read: one row of diamonds, which may touch.
      // Diamonds closer than their width share one, its tooltip naming them all.
      let prev: MarkItem | null = null;
      for (const m of marks.sort((a, b) => a.x1 - b.x1)) {
        m.icon = true;
        m.row = 0;
        if (prev && m.x1 < prev.x2 + 2) {
          prev.m = { ...prev.m, title: `${prev.m.title}\n${m.m.title}` };
          items.splice(items.indexOf(m), 1);
          continue;
        }
        m.x2 = m.x1 + 14;
        prev = m;
      }
      markRows = 1;
    }
    // Where each task sits in this lane, for the brackets of the threads that started them.
    const ext = new Map<string, [number, number]>();
    for (const it of items) {
      if (it.kind === 'card') ext.set(it.id, [it.left, it.x2]);
      if (it.kind === 'bundle') for (const t of it.tasks) ext.set(t.id, [it.x1, it.x2]);
    }
    const brackets: Bracket[] = [];
    for (const th of threads) {
      const here = th.tasks.filter((id) => ext.has(id));
      if (here.length < 2) continue;
      const a = Math.min(...here.map((id) => ext.get(id)![0]));
      const b = Math.max(...here.map((id) => ext.get(id)![1]), a + 180);
      brackets.push({ id: th.id, th, n: th.tasks.length, x1: a, x2: b, left: a, row: 0 });
    }
    const bracketRows = pack(brackets);
    const count = counts.get(name) ?? 0;
    const unsorted = name.startsWith('Unsorted');
    const height = Math.max(64, LANE_PAD * 2 + bracketRows * BRACKET + rows * (CARD_H + ROW_GAP) - ROW_GAP + markRows * MARK_H + (markRows && rows ? 2 : 0));
    lanes.push({ name: unsorted ? name.replace(/^Unsorted · /, '') : name, sub: `${unsorted ? 'folder' : laneKind} · ${count} task${count === 1 ? '' : 's'}`, unsorted, top, height, items, brackets, bracketRows, rows, count });
    top += height;
  }
  return { lanes, axisMarks: axis, height: top, older };
}

const cardY = (l: LaneBox, row: number) => l.top + LANE_PAD + l.bracketRows * BRACKET + row * (CARD_H + ROW_GAP);
const markY = (l: LaneBox, row: number) => l.top + LANE_PAD + l.bracketRows * BRACKET + l.rows * (CARD_H + ROW_GAP) + row * MARK_H;

// ---------- Pieces shared by both layouts ----------

function Thumb({ p, big }: { p: Preview | null; big?: boolean }) {
  if (!hasThumb(p)) return null;
  return (
    <span className={big ? 'tlv-pic' : 'tlv-thumb'}>
      <PreviewThumb p={p} />
    </span>
  );
}

function MetricPick({ data, choice, setChoice }: { data: TLData; choice: string; setChoice: (v: string) => void }) {
  if (!data.metrics.length) return null;
  return (
    <select className="tlv-pick" value={data.metric?.id ?? 'none'} onChange={(e) => setChoice(e.target.value)} aria-label="Metric to follow">
      {data.metrics.map((m) => (
        <option key={m.id} value={m.id}>
          {m.title} · {m.dashboard}
        </option>
      ))}
      <option value="none">No metric</option>
    </select>
  );
}

const fmtVal = (v: number) => (Math.abs(v) >= 100 ? String(Math.round(v)) : String(Math.round(v * 10) / 10));
function metricSummary(m: MetricTrack) {
  const pts = m.points;
  const last = pts[pts.length - 1];
  const first = pts[0];
  const delta = last && first ? last.value - first.value : 0;
  const worse = m.better === 'lower' ? delta > 0 : m.better === 'higher' ? delta < 0 : false;
  return { last, first, delta, worse, unit: m.unit ? ` ${m.unit}` : '' };
}

/** What happened in the window, for the header: since when, done, running, waiting on the user. */
function counts(tasks: TLTask[], start: number, end = Infinity) {
  let done = 0;
  let run = 0;
  let you = 0;
  for (const t of tasks) {
    const tone = toneOf(t);
    if (tone === 'done' && (t.end ?? 0) >= start && (t.end ?? 0) <= end) done++;
    else if (tone === 'run') run++;
    else if (tone === 'you') you++;
  }
  return { done, run, you };
}

// ---------- Desktop ----------

/** What the decision popover shows, read from a marker in one place: title, text, date, Spec entry, source link. */
function decisionView(m: Marker, pid: string) {
  return {
    title: m.title.split('\n')[0],
    text: m.body ?? '',
    at: m.at,
    entry: m.doc_id ? { label: m.doc_title ?? 'Spec entry', href: href('p', pid, 'spec', m.doc_id) } : null,
    source: { label: m.task_id ? (m.in_discussion ? 'Discussion' : 'Task') : 'Journal', href: decisionLink(m, pid) },
  };
}

/** Where a decision leads: the discussion or task it was made in, else its journal entry. */
function decisionLink(m: Marker, pid: string): string {
  if (m.task_id) return href('p', pid, m.in_discussion ? 'discussions' : 'tasks', m.task_id);
  return href('p', pid, 'overview', 'journal', m.id);
}

/** Where a decision leads: the Spec entry it concerns and the task or discussion it came from. */
function MarkLinks({ m, pid }: { m: Marker; pid: string }) {
  const v = decisionView(m, pid);
  return (
    <span className="tlv-mark-links">
      {v.entry && <a className="btn small" href={v.entry.href}>Spec: {v.entry.label}</a>}
      <a className="btn small" href={v.source.href}>{v.source.label}</a>
    </span>
  );
}

type Sel = { kind: 'task'; id: string } | { kind: 'bundle'; id: string } | { kind: 'mark'; id: string; x: number; y: number } | null;

/** The nearest element that scrolls vertically (the page's scroller), for dragging up and down through the lanes. */
function scrollParent(el: HTMLElement | null): HTMLElement {
  for (let p = el?.parentElement; p; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY;
    if ((o === 'auto' || o === 'scroll') && p.scrollHeight > p.clientHeight) return p;
  }
  return (document.scrollingElement as HTMLElement) ?? document.documentElement;
}

/** The project's host jobs, by task (what runs or waits on a host: jobs.tsx). */
type Jobs = { running: RunningCommand[]; queued: QueuedJob[] };
const jobText = (jobs: Jobs, id: string) => { const j = jobsOf(jobs, id); return jobLine(j.running, j.queued); };
const jobsOf = (jobs: Jobs, id: string) => ({ running: jobs.running.filter((j) => j.task_id === id), queued: jobs.queued.filter((q) => q.task_id === id) });

/** The quiet stretches of the loaded days to fold, in hours from `start`: no task active (a running one up to now), no marker, a task's end counts as a moment. */
function quietFolds(tasks: TLTask[], markers: Marker[], start: number, now: number): Fold[] {
  const h = (ts: number) => (ts - start) / HOUR;
  const busy: [number, number][] = [];
  for (const t of tasks) {
    for (const g of t.segments) if (g.kind === 'active') busy.push([h(g.from), h(Math.min(now, g.to))]);
    if (toneOf(t) === 'run') busy.push([h(t.segments[t.segments.length - 1]?.from ?? now), h(now)]);
    if (t.end != null) busy.push([h(t.end), h(t.end)]);
  }
  for (const m of markers) busy.push([h(m.at), h(m.at)]);
  return quietGaps(busy, 0, h(now));
}

type DeskProps = { jobs: Jobs; data: TLData; pid: string; pph: number; setPph: (v: number) => void; nowKey: number; group: Group; onEarlier: (days: number) => void };

function DesktopTimeline({ jobs, data, pid, pph, setPph, nowKey, group, onEarlier }: DeskProps) {
  const z = { pxPerHour: pph, step: (pph >= 20 ? 'hour' : 'day') as 'hour' | 'day' };
  const scroller = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const [sel, setSel] = useState<Sel>(null);
  const start = data.from;
  const shown = useMemo(() => data.tasks.filter((t) => shownIn(t, start)), [data, start]);
  const laneOf = (t: TLTask) => t.lanes?.[group] || 'No section';
  const laneKind = group === 'folders' ? 'folder' : group === 'auto' && data.sections <= 3 ? 'entry' : 'section';
  const lastProjected = Math.max(data.now, ...shown.map((t) => t.projected?.to ?? 0));
  const end0 = Math.min(data.now + Math.max((250 / pph) * HOUR, 2 * HOUR), lastProjected);
  const end = end0 + (CARD_MIN / z.pxPerHour) * HOUR;
  // Quiet stretches (no task active, no marker) fold into thin bands; a tapped band stays open (keyed by its start).
  const [opened, setOpened] = useState<Set<number>>(() => new Set());
  const folds = useMemo(() => quietFolds(shown, data.markers, start, data.now).filter((f) => !opened.has(Math.round(start + f.a * HOUR))), [shown, data, start, opened]);
  const x = (ts: number) => foldX((Math.max(start, ts) - start) / HOUR, z.pxPerHour, folds);
  const W = Math.ceil(x(end)) + 16;
  const metric = data.metric && data.metric.points.length ? data.metric : null;
  const top0 = AXIS + (metric ? METRIC : 0);
  const [showOlder, setShowOlder] = useState(false);
  const layout = useMemo(
    () => layoutLanes(shown, data.markers.filter((m) => m.at >= start), data.threads, laneOf, laneKind, x, data.now, z.pxPerHour, top0, showOlder),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [shown, data, group, pph, top0, folds, showOlder],
  );
  const H = layout.height + 8;

  // Pan and zoom (tlzoom.ts): the scroller's scrollLeft is the view; a zoom sets the scale and, once it is drawn, the
  // scroll that keeps the point it was made around in place.
  const pphRef = useRef(pph);
  pphRef.current = pph;
  const pending = useRef<number | null>(null);
  const geo = (): Geo => ({ hours: (end0 - start) / HOUR, extra: CARD_MIN + 16, width: scroller.current?.clientWidth ?? 1000, folds });
  const geoRef = useRef(geo);
  geoRef.current = geo;
  const zoomTo = (to: View) => {
    if (to.pph === pphRef.current && pending.current == null) {
      if (scroller.current) scroller.current.scrollLeft = to.scroll;
      return;
    }
    pending.current = to.scroll;
    pphRef.current = to.pph;
    setPph(to.pph);
  };
  // Selecting a task glides the view to fit it and what its selection lights up, centred on it.
  const anim = useRef(0);
  const glide = (to: View) => {
    cancelAnimationFrame(anim.current);
    const from = current();
    const t0 = performance.now();
    const step = (ts: number) => {
      const k = Math.min(1, (ts - t0) / 420);
      zoomRef.current.zoomTo(tween(from, to, k, geoRef.current()));
      if (k < 1) anim.current = requestAnimationFrame(step);
    };
    anim.current = requestAnimationFrame(step);
  };
  const hoursOf = (ts: number) => (ts - start) / HOUR;
  const extentOf = (t: TLTask): [number, number] => {
    const sp = spansOf(t, (12 / pphRef.current) * HOUR);
    const a = sp.length ? sp[sp.length - 1][0] : t.end ?? data.now;
    const b = isOpen(t) && toneOf(t) !== 'sched' ? data.now : sp.length ? sp[sp.length - 1][1] : a;
    return [hoursOf(Math.max(start, a)), hoursOf(Math.max(start, b))];
  };
  const selectTask = (id: string, toggle = true) => {
    if (toggle && sel?.kind === 'task' && sel.id === id) return setSel(null);
    setSel({ kind: 'task', id });
    const t = data.tasks.find((o) => o.id === id);
    if (!t) return;
    const [a, b] = extentOf(t);
    let lo = a;
    let hi = b;
    for (const rid of relatedOf(t, data.tasks)) {
      const o = data.tasks.find((x) => x.id === rid);
      if (!o || !shownIn(o, start)) continue;
      const [oa, ob] = extentOf(o);
      lo = Math.min(lo, oa);
      hi = Math.max(hi, ob);
    }
    // The tile is at least CARD_MIN wide: leave room for it right of its span.
    glide(fitView((a + b) / 2, lo, hi, geoRef.current(), 40 + CARD_MIN / 2));
  };
  const current = (): View => ({ pph: pphRef.current, scroll: pending.current ?? scroller.current?.scrollLeft ?? 0 });
  const zoomRef = useRef({ zoomTo, current });
  zoomRef.current = { zoomTo, current };
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && pending.current != null) el.scrollLeft = pending.current;
    pending.current = null;
  }, [pph]);
  // Open on the last day with now near the right edge, what is projected in sight; Now or a preset goes back to now.
  const opening = useRef(true);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (opening.current) zoomTo(openView(hoursOf(data.now), OPEN_HOURS, geo(), OPEN_RIGHT));
    else el.scrollLeft = Math.max(0, x(data.now) - (el.clientWidth - OPEN_RIGHT));
    opening.current = false;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nowKey]);
  // Earlier data arrived: the canvas grew on the left (and the folds moved with it), so keep the same time in view.
  const loadedFrom = useRef(data.from);
  const lastFolds = useRef(folds);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && data.from < loadedFrom.current) el.scrollLeft = shiftForEarlier(el.scrollLeft, (loadedFrom.current - data.from) / HOUR, pph, lastFolds.current, folds);
    loadedFrom.current = data.from;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data.from]);
  useLayoutEffect(() => {
    lastFolds.current = folds;
  });
  // The header counts what is in view, once panning settles.
  const [[viewFrom, viewTo], setView] = useState([data.now - 3 * DAY, Infinity]);
  const settle = useRef(0);
  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    const more = earlierDays(el.scrollLeft, el.clientWidth, data.days);
    if (more) onEarlier(more);
    clearTimeout(settle.current);
    const f = geoRef.current().folds;
    settle.current = window.setTimeout(() => setView([start + foldHour(el.scrollLeft, pphRef.current, f) * HOUR, start + foldHour(el.scrollLeft + el.clientWidth, pphRef.current, f) * HOUR]), 150);
  };
  useEffect(onScroll, [pph, data.from]); // eslint-disable-line react-hooks/exhaustive-deps

  // Ctrl+wheel pans through time and a trackpad pinch (ctrl+wheel in small steps, or Safari's gesture events) zooms;
  // a plain wheel is left to scroll the page through the lanes. Two fingers pinch on a touch screen; one pans natively.
  useEffect(() => {
    const el = scroller.current;
    const b = body.current;
    if (!el || !b) return;
    const at = (clientX: number) => clientX - el.getBoundingClientRect().left;
    const wheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      const { zoomTo, current } = zoomRef.current;
      if (isPinchWheel(e)) zoomTo(zoomAt(current(), at(e.clientX), wheelFactor(e.deltaY, e.deltaMode), geoRef.current()));
      else el.scrollLeft += (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? el.clientWidth : 1) * (e.deltaY || e.deltaX);
    };
    let touch: { v: View; mid: number; d: number } | null = null;
    const two = (e: TouchEvent) => {
      const [p, q] = [e.touches[0], e.touches[1]];
      return { mid: at((p.clientX + q.clientX) / 2), d: Math.hypot(p.clientX - q.clientX, p.clientY - q.clientY) };
    };
    const tstart = (e: TouchEvent) => {
      if (e.touches.length === 2) touch = { v: zoomRef.current.current(), ...two(e) };
    };
    const tmove = (e: TouchEvent) => {
      if (!touch || e.touches.length !== 2) return;
      if (e.cancelable) e.preventDefault();
      const n = two(e);
      zoomRef.current.zoomTo(pinch(touch.v, touch.mid, touch.d, n.mid, n.d, geoRef.current()));
    };
    const tend = (e: TouchEvent) => {
      if (e.touches.length < 2) touch = null;
    };
    let gesture: { v: View; at: number } | null = null;
    const gstart = (e: Event) => {
      e.preventDefault();
      if (!touch) gesture = { v: zoomRef.current.current(), at: at((e as MouseEvent).clientX ?? el.clientWidth / 2) };
    };
    const gchange = (e: Event) => {
      e.preventDefault();
      if (gesture && !touch) zoomRef.current.zoomTo(zoomAt(gesture.v, gesture.at, (e as unknown as { scale: number }).scale || 1, geoRef.current()));
    };
    const gend = () => (gesture = null);
    b.addEventListener('wheel', wheel, { passive: false });
    el.addEventListener('touchstart', tstart, { passive: true });
    el.addEventListener('touchmove', tmove, { passive: false });
    el.addEventListener('touchend', tend);
    el.addEventListener('touchcancel', tend);
    b.addEventListener('gesturestart', gstart);
    b.addEventListener('gesturechange', gchange);
    b.addEventListener('gestureend', gend);
    return () => {
      b.removeEventListener('wheel', wheel);
      el.removeEventListener('touchstart', tstart);
      el.removeEventListener('touchmove', tmove);
      el.removeEventListener('touchend', tend);
      el.removeEventListener('touchcancel', tend);
      b.removeEventListener('gesturestart', gstart);
      b.removeEventListener('gesturechange', gchange);
      b.removeEventListener('gestureend', gend);
    };
  }, []);

  // Dragging with the mouse pans both ways (time across, lanes up and down); a drag is never a click.
  const drag = useRef<{ x: number; y: number; sl: number; st: number; sp: HTMLElement; moved: boolean } | null>(null);
  const dragged = useRef(false);
  const [dragging, setDragging] = useState(false);
  const onPointerDown = (e: RPointerEvent) => {
    dragged.current = false;
    cancelAnimationFrame(anim.current);
    if (e.pointerType !== 'mouse' || e.button !== 0 || !scroller.current) return;
    const sp = scrollParent(scroller.current);
    drag.current = { x: e.clientX, y: e.clientY, sl: scroller.current.scrollLeft, st: sp.scrollTop, sp, moved: false };
    const move = (m: PointerEvent) => {
      const d = drag.current;
      if (!d || !scroller.current) return;
      const dx = m.clientX - d.x;
      const dy = m.clientY - d.y;
      if (!d.moved && !isDrag(dx, dy)) return;
      if (!d.moved) setDragging(true);
      d.moved = dragged.current = true;
      scroller.current.scrollLeft = d.sl - dx;
      d.sp.scrollTop = d.st - dy;
    };
    const up = () => {
      drag.current = null;
      setDragging(false);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };
  const stopDragClick = (e: RMouseEvent) => {
    if (!dragged.current) return;
    dragged.current = false;
    e.stopPropagation();
    e.preventDefault();
  };
  const zoomBy = (f: number) => {
    const el = scroller.current;
    zoomTo(zoomAt(current(), (el?.clientWidth ?? 0) / 2, f, geo()));
  };
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && setSel(null);
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, []);

  // Where each task is drawn.
  const where = new Map<string, { x1: number; x2: number; y: number; lane: LaneBox; item: Item }>();
  for (const l of layout.lanes)
    for (const it of l.items) {
      const y = cardY(l, it.row);
      if (it.kind === 'card') where.set(it.id, { x1: it.x1, x2: it.x2, y, lane: l, item: it });
      if (it.kind === 'bundle') for (const t of it.tasks) where.set(t.id, { x1: it.x1, x2: it.x2, y, lane: l, item: it });
    }
  const selTask = sel?.kind === 'task' ? data.tasks.find((t) => t.id === sel.id) ?? null : null;
  const selDetail = useDetail(pid, selTask);
  const selBundle = sel?.kind === 'bundle' ? layout.lanes.flatMap((l) => l.items).find((i): i is BundleItem => i.kind === 'bundle' && i.id === sel.id) ?? null : null;
  const related = selTask ? relatedOf(selTask, data.tasks) : selBundle ? new Set(selBundle.tasks.map((t) => t.id)) : null;
  const bright = (ids: string[]) => !related || ids.some((id) => related.has(id));

  // Links for the selected task: waits-for arrows, its thread's bracket, "also in" chips for other entries it implements, its metric points.
  const links: { key: string; d: string; cls: string }[] = [];
  const also: { key: string; x: number; y: number; label: string }[] = [];
  if (selTask) {
    const me = where.get(selTask.id);
    for (const o of data.tasks) {
      const pairs: [string, string][] = [];
      if (o.waits_for.includes(selTask.id)) pairs.push([selTask.id, o.id]);
      if (selTask.waits_for.includes(o.id)) pairs.push([o.id, selTask.id]);
      for (const [a, b] of pairs) {
        const A = where.get(a);
        const B = where.get(b);
        if (!A || !B) continue;
        const y1 = A.y + CARD_H / 2;
        const y2 = B.y + CARD_H / 2;
        const x1 = A.x2;
        const x2 = B.x1;
        links.push({ key: `w${a}${b}`, d: `M${x1},${y1} C${x1 + 40},${y1} ${x2 - 40},${y2} ${x2},${y2}`, cls: 'tlv-link-wait' });
      }
    }
    if (me) {
      const own = me.lane.name;
      const seen = new Set<string>();
      for (const e of selTask.entries) {
        const name = entryLane(e, group, data.sections);
        const lane = name && name !== own && !seen.has(name) ? layout.lanes.find((l) => l.name === name) : undefined;
        if (!lane) continue;
        seen.add(name!);
        const cx = me.x1 + 24;
        const cy = lane.top + 4;
        also.push({ key: name!, x: cx, y: cy, label: `also: ${selTask.title}` });
        links.push({ key: `a${name}`, d: `M${me.x1 + 40},${me.y + CARD_H} C${me.x1 + 40},${(me.y + CARD_H + cy) / 2} ${cx + 16},${(me.y + CARD_H + cy) / 2} ${cx + 16},${cy + (cy > me.y ? 0 : 20)}`, cls: 'tlv-link-also' });
      }
    }
  }

  // The metric track.
  let metricEl: ReactNode = null;
  let pointOf = new Map<string, [number, number]>();
  if (metric) {
    const vals = metric.points.map((p) => p.value).concat(metric.target != null ? [metric.target] : []);
    const lo = Math.min(...vals);
    const hi = Math.max(...vals);
    const pad = (hi - lo || Math.abs(hi) || 1) * 0.2;
    const y = (v: number) => AXIS + 10 + (1 - (v - (lo - pad)) / (hi - lo + 2 * pad)) * (METRIC - 22);
    const pts = metric.points.map((p) => ({ ...p, px: x(p.at), py: y(p.value) }));
    const tail = pts[pts.length - 1];
    pointOf = new Map(pts.filter((p) => p.task_id).map((p) => [p.task_id!, [p.px, p.py] as [number, number]]));
    const s = metricSummary(metric);
    metricEl = (
      <g className="tlv-metric">
        {metric.target != null && <line x1={0} x2={W} y1={y(metric.target)} y2={y(metric.target)} className="tlv-target" />}
        <polyline points={pts.map((p) => `${p.px},${p.py}`).join(' ')} className="tlv-mline" />
        {/* No refresh since: the last value holds until now. */}
        <line x1={tail.px} x2={x(data.now)} y1={tail.py} y2={tail.py} className="tlv-mline tlv-mhold" />
        {pts.map((p, i) => (
          <circle
            key={i}
            cx={p.px}
            cy={p.py}
            r={selTask && p.task_id === selTask.id ? 5 : i === pts.length - 1 ? 4.5 : 3}
            className={`tlv-mpoint${p.task_id ? ' linked' : ''}${related && !(p.task_id && related.has(p.task_id)) ? ' dim' : ''}`}
            onClick={(e) => {
              e.stopPropagation();
              if (p.task_id) selectTask(p.task_id, false);
            }}
          >
            <title>{`${fmtVal(p.value)}${s.unit} · ${dateTime(p.at)}`}</title>
          </circle>
        ))}
        <text x={Math.max(x(data.now) - 6, 220)} y={AXIS + 12} textAnchor="end" className="tlv-mvalue">
          {fmtVal(s.last.value)}
          {s.unit}
          {pts.length > 1 && <tspan className={s.worse ? 'tlv-worse' : 'tlv-mdelta'}>{` · ${s.delta >= 0 ? '+' : '−'}${fmtVal(Math.abs(s.delta))} since ${weekdayDate(s.first.at).split(' ')[0]}`}</tspan>}
        </text>
      </g>
    );
  }
  if (selTask) {
    const me = where.get(selTask.id);
    const p = pointOf.get(selTask.id);
    if (me && p) links.push({ key: 'metric', d: `M${p[0]},${p[1] + 5} L${p[0]},${me.y}`, cls: 'tlv-link-metric' });
  }

  const inFold = (ts: number) => folds.some((f) => ts > start + f.a * HOUR && ts < start + f.b * HOUR);
  const ticks = axisTicks(start, end, z.step).filter((t) => !inFold(t.t));
  const every = Math.max(1, Math.ceil(64 / ((z.step === 'day' ? 24 : 1) * z.pxPerHour)));
  const c = counts(shown, viewFrom, viewTo);

  // The popover under (or over) the selection, kept inside the part of the canvas in view.
  const inView = (x0: number, w: number) => {
    const el = scroller.current;
    const lo = (el?.scrollLeft ?? 0) + 4;
    const hi = el ? el.scrollLeft + el.clientWidth - 4 : W - 4;
    return Math.max(lo, Math.min(x0, hi - w));
  };
  let pop: ReactNode = null;
  const anchor = selTask ? where.get(selTask.id) : undefined;
  if (anchor && selTask) {
    const PW = 300;
    const PH = selTask.previews_n ? 380 : 210;
    const summary = selDetail?.summary || selTask.summary;
    const below = anchor.y + CARD_H + 6 + PH < H || anchor.y - PH - 6 < 0;
    const left = inView(anchor.x1, PW);
    const style = below ? { left, top: anchor.y + CARD_H + 6, width: PW } : { left, top: Math.max(0, anchor.y - 6 - PH), width: PW, maxHeight: PH };
    pop = (
      <div className="tlv-pop" style={style} onClick={(e) => e.stopPropagation()}>
        <PreviewStrip key={selTask.id} ps={selDetail?.previews ?? (selTask.thumb ? [selTask.thumb] : [])} pid={pid} />
        <b className="tlv-pop-title">{selTask.title}</b>
        <span className={`tlv-pop-sub tone-${toneOf(selTask)}`}>{subLine(selTask, spansOf(selTask, (12 / z.pxPerHour) * HOUR).length, data.now)}</span>
        <span className="muted small">{taskFacts(selTask)}</span>
        {summary && <span className="tlv-pop-summary">{summary}</span>}
        {popMeta(selTask, data) && <span className="muted small">{popMeta(selTask, data)}</span>}
        <a className="btn small" href={itemHref(pid, selTask)}>Open</a>
      </div>
    );
  }
  if (selBundle) {
    const a = where.get(selBundle.tasks[0].id)!;
    const PW = 300;
    const PH = Math.min(320, 60 + selBundle.tasks.length * 30);
    const below = a.y + 34 + 14 + PH < H || a.y - PH - 6 < 0;
    const left = inView(a.x1, PW);
    pop = (
      <div className="tlv-pop" style={below ? { left, top: a.y + 48, width: PW } : { left, top: Math.max(0, a.y - 6 - PH), width: PW, maxHeight: PH }} onClick={(e) => e.stopPropagation()}>
        <b className="tlv-pop-title">{selBundle.tasks.length} more tasks · {bundleSpan(selBundle.tasks)}</b>
        <ul className="tlv-pop-list">
          {selBundle.tasks.map((t) => (
            <li key={t.id}>
              <a href={itemHref(pid, t)}>{t.title}</a>
              <span className={`small tone-${toneOf(t)}`}>{subLine(t, 1, data.now)}</span>
            </li>
          ))}
        </ul>
      </div>
    );
  }
  // A decision's card: beside the pointer while hovering, or where it was tapped (with Open) on a touch screen.
  const selMark = sel?.kind === 'mark' ? data.markers.find((m) => m.id === sel.id) ?? null : null;
  const markCard = (m: Marker, px: number, py: number, open: boolean) => {
    const PW = 320;
    const el = scroller.current;
    const right = el ? el.scrollLeft + el.clientWidth : W;
    const left = inView(px + 16 + PW > right ? px - 16 - PW : px + 16, PW);
    return (
      <div className={`tlv-pop tlv-mark-pop${open ? '' : ' hover'}`} style={{ left, top: Math.max(4, Math.min(py + 12, H - 180)), width: PW }} onClick={(e) => e.stopPropagation()}>
        <b className="tlv-pop-title">◆ {decisionView(m, pid).title}</b>
        {m.body && <span className="tlv-mark-body">{decisionView(m, pid).text}</span>}
        <span className="muted small">Decision · {dateTime(decisionView(m, pid).at)}</span>
        {open && <MarkLinks m={m} pid={pid} />}
      </div>
    );
  };
  if (selMark && sel?.kind === 'mark') pop = markCard(selMark, sel.x, sel.y, true);
  const [hover, setHover] = useState<{ m: Marker; x: number; y: number } | null>(null);
  const lastPointer = useRef('mouse');
  const canvasAt = (e: { clientX: number; clientY: number; currentTarget: Element }) => {
    const r = (e.currentTarget.closest('.tlv-canvas') as HTMLElement).getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const markProps = (m: Marker) => ({
    href: decisionLink(m, pid),
    onMouseMove: (e: RMouseEvent) => lastPointer.current === 'mouse' && setHover({ m, ...canvasAt(e) }),
    onMouseLeave: () => setHover(null),
    onClick: (e: RMouseEvent) => {
      e.stopPropagation();
      e.preventDefault();
      setHover(null);
      setSel(sel?.kind === 'mark' && sel.id === m.id ? null : { kind: 'mark', id: m.id, ...canvasAt(e) });
    },
  });

  return (
    <div className="tlv">
      <div className="tlv-head">
        <p className="tlv-summary muted small">
          {viewTo < data.now ? (weekdayDate(viewFrom) === weekdayDate(viewTo) ? weekdayDate(viewFrom) : `${weekdayDate(viewFrom)} to ${weekdayDate(viewTo)}`) : `Since ${weekdayDate(viewFrom).split(' ')[0]}`} · {c.done} done · {c.run} running{c.you ? <> · <span className="tlv-you-count">{c.you} wait{c.you === 1 ? 's' : ''} on you</span></> : null}
        </p>
        <span className="tlv-zoom">
          <button type="button" className="chip" onClick={() => zoomBy(1 / STEP)} aria-label="Zoom out" title="Zoom out">−</button>
          <button type="button" className="chip" onClick={() => zoomBy(STEP)} aria-label="Zoom in" title="Zoom in">+</button>
        </span>
      </div>
      <div className="tlv-body" ref={body} onClick={() => setSel(null)} onClickCapture={stopDragClick} onPointerDownCapture={(e) => (lastPointer.current = e.pointerType)}>
        <div className="tlv-names" style={{ height: H }}>
          {metric && (
            <div className="tlv-name tlv-name-metric" style={{ top: AXIS, height: METRIC }} onClick={(e) => e.stopPropagation()}>
              <b>{metric.title}</b>
              <span className="muted small">{metric.dashboard} · tile</span>
            </div>
          )}
          {layout.older && (
            <button type="button" className="tlv-name tlv-older" style={{ top: layout.older.top, height: OLDER_H }} aria-expanded={showOlder} onClick={(e) => { e.stopPropagation(); setShowOlder(!showOlder); }} title={layout.older.names.join('\n')}>
              <b>{showOlder ? '▾' : '▸'} Older ({layout.older.names.length})</b>
              <span className="muted small">nothing in 7 days</span>
            </button>
          )}
          {layout.lanes.map((l) => (
            <div key={l.name} className="tlv-name" style={{ top: l.top, height: l.height }}>
              <b title={l.name}>{l.name}</b>
              <span className={l.unsorted ? 'tlv-unsorted small' : 'muted small'}>
                {l.sub}
                {l.unsorted && (
                  <>
                    {' · '}
                    <a href={href('p', pid, 'spec')} onClick={(e) => e.stopPropagation()}>Add to Spec?</a>
                  </>
                )}
              </span>
            </div>
          ))}
        </div>
        <div className={`tlv-scroll${dragging ? ' dragging' : ''}`} ref={scroller} onScroll={onScroll} onPointerDown={onPointerDown}>
          <div className="tlv-canvas" style={{ width: W, minWidth: '100%', height: H }}>
            <svg width="100%" height={H} className="tlv-svg" aria-hidden="true">
              {layout.lanes.map((l, i) => (i % 2 ? <rect key={l.name} x={0} y={l.top} width="100%" height={l.height} className="tlv-band" /> : null))}
              {layout.older && <rect x={0} y={layout.older.top} width="100%" height={OLDER_H} className="tlv-older-band" />}
              {folds.map((f) => {
                const b = foldBand(f, z.pxPerHour, folds);
                return <rect key={f.a} x={b.x} y={20} width={b.w} height={H - 20} className="tlv-fold" />;
              })}
              {ticks.map(({ t, label, major }, i) => (
                <g key={t}>
                  <line x1={x(t)} x2={x(t)} y1={20} y2={H} className={major ? 'tlv-grid' : 'tlv-grid minor'} />
                  {i % every === 0 && Math.abs(x(t) - x(data.now)) > 44 && (
                    <text x={x(t) + 4} y={15} className="tlv-tick">
                      {z.step === 'day' ? weekdayDate(t).replace(/ \w+ /, ' ') : label}
                    </text>
                  )}
                </g>
              ))}
              {metricEl}
              {layout.lanes.flatMap((l) =>
                l.brackets.map((b) => {
                  const y = l.top + LANE_PAD + b.row * BRACKET;
                  const on = !related || (selTask?.discussion === b.th.id);
                  return (
                    <g key={`${l.name}-${b.id}`} className={`tlv-bracket${on ? '' : ' dim'}${selTask?.discussion === b.th.id ? ' sel' : ''}`}>
                      <path d={`M${b.x1},${y + BRACKET - 2} v-8 q0,-6 6,-6 h${b.x2 - b.x1 - 12} q6,0 6,6 v8`} />
                    </g>
                  );
                }),
              )}
              {layout.lanes.flatMap((l) =>
                l.items.flatMap((it) =>
                  it.kind === 'card' && it.pre.length
                    ? it.pre.map(([a, b], i) => {
                        const y = cardY(l, it.row) + CARD_H / 2;
                        const next = it.pre[i + 1]?.[0] ?? it.x1;
                        const dim = !bright([it.id]);
                        return (
                          <g key={`${it.id}-${i}`} className={`tlv-pre tone-${toneOf(it.t)}${dim ? ' dim' : ''}`}>
                            <rect x={a} y={y - 3} width={Math.max(3, b - a)} height={6} rx={3} />
                            <line x1={b + 2} x2={next - 2} y1={y} y2={y} className="tlv-gap" />
                          </g>
                        );
                      })
                    : [],
                ),
              )}
              {data.markers.filter((m) => m.kind === 'release' && m.at >= start).map((m) => (
                <line key={`rl${m.id}`} x1={x(m.at)} x2={x(m.at)} y1={20} y2={H} className="tlv-release-line" />
              ))}
              <line x1={x(data.now)} x2={x(data.now)} y1={AXIS - 8} y2={H} className="tlv-now" />
            </svg>
            {folds.map((f) => {
              const b = foldBand(f, z.pxPerHour, folds);
              if (b.w < 12) return null;
              const label = `${quietLabel(f.b - f.a)} quiet`;
              return (
                <button
                  key={`f${f.a}`}
                  type="button"
                  className="tlv-fold-tap"
                  style={{ left: b.x, top: AXIS, width: b.w, height: H - AXIS }}
                  title={`${label}: ${dateTime(start + f.a * HOUR)} to ${dateTime(start + f.b * HOUR)}. Tap to open.`}
                  aria-label={`${label}, open`}
                  onClick={(e) => {
                    e.stopPropagation();
                    setOpened(new Set(opened).add(Math.round(start + f.a * HOUR)));
                  }}
                >
                  <span>{label}</span>
                </button>
              );
            })}
            {layout.axisMarks.map((m) => (
              <AxisMark key={m.id} m={m} x={x(m.at)} pid={pid} decision={m.kind === 'decision' ? markProps(m) : undefined} />
            ))}
            {layout.lanes.flatMap((l) =>
              l.brackets.map((b) => (
                <a
                  key={`bl-${l.name}-${b.id}`}
                  className={`tlv-bracket-label${!related || selTask?.discussion === b.th.id ? '' : ' dim'}`}
                  style={{ left: b.x1 + 10, top: l.top + LANE_PAD + b.row * BRACKET - 4, maxWidth: b.x2 - b.x1 - 20 }}
                  href={href('p', pid, 'discussions', b.th.id)}
                  onClick={(e) => e.stopPropagation()}
                  title={`${b.th.title}\n${threadSpan(b.th, data)}`}
                >
                  ◇ Thread: {b.th.title} → {b.n} tasks · {threadSpan(b.th, data)}
                </a>
              )),
            )}
            {layout.lanes.flatMap((l) =>
              l.items.map((it) => {
                const top = cardY(l, it.row);
                if (it.kind === 'mark') {
                  const cls = `tlv-mark tlv-mark-${it.m.kind}${it.icon ? ' icon' : ''}${related && !(it.m.task_id && related.has(it.m.task_id)) ? ' dim' : ''}`;
                  const style = { left: it.x1, top: markY(l, it.row), maxWidth: it.x2 - it.x1 };
                  return it.m.kind === 'decision' ? (
                    <a key={it.id} className={cls} style={style} {...markProps(it.m)}>
                      ◆{!it.icon && ` ${it.m.title}`}
                    </a>
                  ) : (
                    <span key={it.id} className={cls} style={style} title={`${it.m.title}\n${dateTime(it.m.at)}`}>
                      ↗{!it.icon && ` ${it.m.title}`}
                    </span>
                  );
                }
                if (it.kind === 'bundle') {
                  const on = sel?.kind === 'bundle' && sel.id === it.id;
                  return (
                    <button
                      key={it.id}
                      type="button"
                      className={`tlv-bundle${on ? ' sel' : ''}${bright(it.tasks.map((t) => t.id)) ? '' : ' dim'}`}
                      style={{ left: it.x1, top: top + 8, width: it.x2 - it.x1 }}
                      onClick={(e) => {
                        e.stopPropagation();
                        setSel(on ? null : { kind: 'bundle', id: it.id });
                      }}
                      title={it.tasks.map((t) => t.title).join('\n')}
                    >
                      <span className="tlv-minibars">{it.tasks.slice(0, 4).map((t) => <i key={t.id} className={`tone-${toneOf(t)}`} />)}</span>+{it.tasks.length}
                    </button>
                  );
                }
                const t = it.t;
                const tone = toneOf(t);
                const on = selTask?.id === t.id;
                const pct = tone === 'run' ? Math.max(8, t.done_when.total ? (100 * t.done_when.ticked) / t.done_when.total : 40) : tone === 'sched' || tone === 'idle' ? 0 : 100;
                return (
                  <button
                    key={it.id}
                    type="button"
                    className={`tlv-card tone-${tone}${on ? ' sel' : ''}${bright([t.id]) ? '' : ' dim'}`}
                    style={{ left: it.x1, top, width: it.x2 - it.x1, height: CARD_H }}
                    onClick={(e) => {
                      e.stopPropagation();
                      selectTask(t.id);
                    }}
                    title={`${t.title}\n${dateTime(t.start)} to ${t.end ? dateTime(t.end) : 'now'}`}
                  >
                    <span className="tlv-card-text">
                      <b>{t.title}</b>
                      <span className="tlv-card-sub">{(!t.needs && jobText(jobs, t.id)) || subLine(t, it.spans, data.now)}</span>
                    </span>
                    {it.x2 - it.x1 >= 190 && <Thumb p={t.thumb} />}
                    <i className="tlv-card-bar" style={{ width: `${pct}%` }} />
                    {t.asked_by && <span className="tlv-peer">↗ asked by {t.asked_by}</span>}
                  </button>
                );
              }),
            )}
            {also.map((a) => (
              <span key={a.key} className="tlv-also" style={{ left: a.x, top: a.y }}>
                {a.label}
              </span>
            ))}
            {links.length > 0 && (
              <svg width={W} height={H} className="tlv-links" aria-hidden="true">
                <defs>
                  <marker id="tlv-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                    <path d="M0,0 L8,4 L0,8 z" />
                  </marker>
                </defs>
                {links.map((l) => (
                  <path key={l.key} d={l.d} className={l.cls} markerEnd={l.cls === 'tlv-link-wait' ? 'url(#tlv-arrow)' : undefined} />
                ))}
              </svg>
            )}
            <span className="tlv-now-label" style={{ left: x(data.now) + 4 }}>now</span>
            {pop}
            {hover && !pop && markCard(hover.m, hover.x, hover.y, false)}
          </div>
        </div>
      </div>
      <p className="tlv-legend muted small">
        <span><i className="tlv-key tone-done" />done</span>
        <span><i className="tlv-key tone-run" />running</span>
        <span><i className="tlv-key tone-you" />waits on you</span>
        <span><i className="tlv-key tone-sched" />scheduled</span>
        <span className="tlv-l-decision">◆ decision</span>
        <span>▮ +N more tasks</span>
        <span>┄ idle between spans</span>
        <span className="tlv-l-peer">↗ other project</span>
        <span className="tlv-l-release">⚑ release</span>
        <span className="tlv-l-report">| report</span>
      </p>
    </div>
  );
}

/** The popover's facts line: state, driver, time worked, importance. */
function taskFacts(t: TLTask): string {
  const worked = t.work_ms ?? workMs(t);
  return [stateLabel(t.state), t.driver, worked > 0 ? `${dur(worked)} worked` : '', `importance ${t.importance ?? 3}`].filter(Boolean).join(' · ');
}

/** The task's latest previews, one at a time: arrows or a swipe page through them, a tap opens the preview viewer. */
function PreviewStrip({ ps, pid }: { ps: Preview[]; pid: string }) {
  const shown = ps.filter(hasThumb);
  const [i, setI] = useState(0);
  const x0 = useRef<number | null>(null);
  if (!shown.length) return null;
  const n = shown.length;
  const p = shown[Math.min(i, n - 1)];
  const go = (d: number) => setI((k) => (k + d + n) % n);
  return (
    <div
      className="tlv-strip"
      onTouchStart={(e) => (x0.current = e.touches[0].clientX)}
      onTouchEnd={(e) => {
        const dx = x0.current == null ? 0 : e.changedTouches[0].clientX - x0.current;
        x0.current = null;
        if (Math.abs(dx) > 40 && n > 1) go(dx < 0 ? 1 : -1);
      }}
    >
      <button type="button" className="tlv-pic" onClick={() => openPreview(pid, p.id)} title={p.title}>
        <PreviewThumb p={p} />
      </button>
      {n > 1 && (
        <span className="tlv-strip-nav">
          <button type="button" className="chip" onClick={() => go(-1)} aria-label="Previous preview">‹</button>
          <span className="muted small">{Math.min(i, n - 1) + 1} / {n}</span>
          <button type="button" className="chip" onClick={() => go(1)} aria-label="Next preview">›</button>
        </span>
      )}
    </div>
  );
}

/** Opened tiles' previews and summaries, by task and what it had then (a new preview loads them again). */
const details = new Map<string, TLDetail | Promise<TLDetail | null>>();
/** The task's previews (at most 6) and full status summary, loaded once it is opened; null until then or when its row holds all of it. */
function useDetail(pid: string, t: TLTask | null, on = true): TLDetail | null {
  const need = !!t && on && !t.home && (t.previews_n > 1 || t.summary.endsWith('…'));
  const key = t ? `${t.id}|${t.previews_n}|${t.thumb?.id ?? ''}|${t.summary}` : '';
  const [, bump] = useReducer((n: number) => n + 1, 0);
  const had = need ? details.get(key) : undefined;
  useEffect(() => {
    if (!need || details.has(key)) return;
    details.set(
      key,
      api<TLDetail>(`/api/projects/${pid}/timeline/tasks/${t!.id}`).then(
        (d) => (details.set(key, d), bump(), d),
        () => (details.delete(key), null),
      ),
    );
  }, [need, key]); // eslint-disable-line react-hooks/exhaustive-deps
  return had && !(had instanceof Promise) ? had : null;
}

/** The day list's previews under an item: newest first, large, scrolling sideways (touch: swipe; mouse: horizontal wheel, Shift+wheel, drag, edge buttons); a tap opens the preview viewer. The newest comes with the list; "+N" loads the rest. */
function PicStrip({ t, pid }: { t: TLTask; pid: string }) {
  const [more, setMore] = useState(false);
  const detail = useDetail(pid, t, more);
  const shown = (detail?.previews ?? (t.thumb ? [t.thumb] : [])).filter(hasThumb);
  const ref = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; left: number; moved: boolean } | null>(null);
  const [edge, setEdge] = useState({ l: false, r: false });
  const [dragging, setDragging] = useState(false);
  const measure = () => {
    const el = ref.current;
    if (el) setEdge({ l: el.scrollLeft > 4, r: el.scrollLeft + el.clientWidth < el.scrollWidth - 4 });
  };
  useLayoutEffect(measure, [shown.length, detail, more]);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    // Shift+wheel (a mouse's vertical wheel turned sideways) moves the strip; a plain vertical wheel scrolls the page.
    const wheel = (e: WheelEvent) => {
      if (e.ctrlKey || el.scrollWidth <= el.clientWidth) return;
      const dx = e.shiftKey && Math.abs(e.deltaX) < Math.abs(e.deltaY) ? e.deltaY : e.deltaX;
      if (!dx || (!e.shiftKey && Math.abs(e.deltaX) < Math.abs(e.deltaY))) return;
      const max = el.scrollWidth - el.clientWidth;
      if ((dx < 0 && el.scrollLeft <= 0) || (dx > 0 && el.scrollLeft >= max)) return;
      e.preventDefault();
      el.style.scrollSnapType = 'none';
      el.scrollLeft += dx;
    };
    el.addEventListener('wheel', wheel, { passive: false });
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => { el.removeEventListener('wheel', wheel); ro.disconnect(); };
  }, [shown.length]);
  if (!shown.length) return null;
  const page = (dir: -1 | 1) => ref.current?.scrollBy({ left: dir * Math.max(200, ref.current.clientWidth * 0.8), behavior: 'smooth' });
  const down = (e: RPointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== 'mouse' || e.button !== 0 || !ref.current) return;
    drag.current = { x: e.clientX, left: ref.current.scrollLeft, moved: false };
  };
  const move = (e: RPointerEvent<HTMLDivElement>) => {
    const d = drag.current, el = ref.current;
    if (!d || !el) return;
    const dx = e.clientX - d.x;
    if (!d.moved && Math.abs(dx) < 5) return;
    if (!d.moved) { d.moved = true; setDragging(true); el.setPointerCapture(e.pointerId); }
    el.scrollLeft = d.left - dx;
  };
  const up = () => {
    const d = drag.current;
    drag.current = null;
    if (d?.moved) setTimeout(() => setDragging(false), 0);
  };
  return (
    <div className={`tlp-pics-wrap${edge.l ? ' more-l' : ''}${edge.r ? ' more-r' : ''}`}>
      <div
        ref={ref}
        className={`tlp-pics${dragging ? ' dragging' : ''}`}
        onScroll={measure}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={up}
        onClickCapture={(e) => { if (dragging) { e.preventDefault(); e.stopPropagation(); } }}
        onDragStart={(e) => e.preventDefault()}
      >
        {shown.map((p) => (
          <button key={p.id} type="button" className="tlp-pic" onClick={() => openPreview(pid, p.id)} title={p.title} aria-label={`Preview: ${p.title}`}>
            <PreviewThumb p={p} />
          </button>
        ))}
        {!detail && t.previews_n > 1 && (
          <button type="button" className="tlp-pic tlp-pic-more" onClick={() => setMore(true)} aria-label={`${t.previews_n - 1} more previews`} disabled={more}>
            +{t.previews_n - 1}
          </button>
        )}
      </div>
      <button type="button" className="tlp-pics-nav prev" aria-label="Earlier previews" onClick={() => page(-1)}>‹</button>
      <button type="button" className="tlp-pics-nav next" aria-label="More previews" onClick={() => page(1)}>›</button>
    </div>
  );
}

/** The selection's links in words: what it waited on, the thread it came from, other entries it implements. */
function popMeta(t: TLTask, data: TLData): string {
  const name = (id: string) => data.tasks.find((o) => o.id === id)?.title;
  const parts: string[] = [];
  const waited = t.waits_for.map(name).filter(Boolean);
  if (waited.length) parts.push(`waited on ${waited.join(', ')}`);
  const th = t.discussion ? data.threads.find((x) => x.id === t.discussion) : undefined;
  if (th) parts.push(`from ${th.title}`);
  if (t.entries.length > 1) parts.push(`also ${t.entries.slice(1).map((e) => e.title).join(', ')}`);
  if (t.asked_by) parts.push(`asked by ${t.asked_by}`);
  if (t.end) parts.push(dateTime(t.end));
  return parts.join(' · ');
}

/** The span a set of tasks covers: first start to last end, in times of day (dates when it crosses days). */
function spanText(a: number, b: number | null): string {
  const f = (ts: number) => (sameDay(ts, a) ? timeOfDay(ts) : dateTime(ts));
  return b == null ? `${dateTime(a)} to now` : sameDay(a, b) ? `${timeOfDay(a)}–${timeOfDay(b)}` : `${dateTime(a)} – ${f(b)}`;
}
function bundleSpan(ts: TLTask[]): string {
  return spanText(Math.min(...ts.map((t) => t.start)), ts.some((t) => t.end == null) ? null : Math.max(...ts.map((t) => t.end!)));
}
function threadSpan(th: Thread, data: TLData): string {
  const ts = data.tasks.filter((t) => th.tasks.includes(t.id));
  return ts.length ? bundleSpan(ts) : '';
}

function AxisMark({ m, x, pid, decision }: { m: AxisMarker; x: number; pid: string; decision?: object }) {
  const tip = m.tip;
  if (m.kind === 'report') return <i className="tlv-axis-report" style={{ left: x }} title={tip} />;
  if (m.kind === 'release')
    return (
      <a className="tlv-axis-mark tlv-mark-release" style={{ left: x - 4 }} title={tip} href={href('p', pid, 'ship', m.id)} onClick={(e) => e.stopPropagation()}>
        ⚑ {m.title}
      </a>
    );
  if (decision)
    return (
      <a className={`tlv-axis-mark tlv-mark-decision`} style={{ left: x - 5 }} {...decision}>
        ◆
      </a>
    );
  const icon = m.kind === 'decision' ? '◆' : m.kind === 'frame' ? '▭' : '↗';
  const link = m.kind === 'peer' || m.kind === 'frame' ? (m.task_id ? href('p', pid, 'discussions', m.task_id) : undefined) : undefined;
  return link ? (
    <a className={`tlv-axis-mark tlv-mark-${m.kind}`} style={{ left: x - 5 }} title={tip} href={link} onClick={(e) => e.stopPropagation()}>
      {icon}
    </a>
  ) : (
    <span className={`tlv-axis-mark tlv-mark-${m.kind}`} style={{ left: x - 5 }} title={tip}>
      {icon}
    </span>
  );
}

// ---------- Phone ----------

type PItem =
  | { kind: 'task'; key: string; at: number; t: TLTask; lane: string }
  | { kind: 'mark'; key: string; at: number; m: Marker; lane: string | null; reports: number };

/** The phone's list: days newest first; in each, what waits on the user and runs first, then the rest newest first. */
export function phoneDays(data: TLData, start: number, laneOf: (t: TLTask) => string, lane: string | null) {
  // What needs the user stays in the list whichever lane is picked.
  const shown = data.tasks.filter((t) => shownIn(t, start) && (!lane || laneOf(t) === lane || !!t.needs));
  const taskLane = new Map(data.tasks.map((t) => [t.id, laneOf(t)]));
  const items: PItem[] = [];
  const rank: Record<Tone, number> = { you: 3, run: 2, sched: 1, idle: 1, done: 0, dropped: 0 };
  for (const t of shown) {
    const at = isOpen(t) || t.needs ? data.now + rank[toneOf(t)] * 1000 - (t.projected?.from ?? 0) / 1e12 : t.end!;
    items.push({ kind: 'task', key: t.id, at, t, lane: laneOf(t) });
  }
  const releases = data.markers.filter((m) => m.kind === 'release').sort((a, b) => a.at - b.at);
  const reports = data.markers.filter((m) => m.kind === 'report');
  for (const m of data.markers) {
    if (m.at < start || m.kind === 'report') continue;
    const ml = m.task_id ? taskLane.get(m.task_id) ?? null : null;
    if (lane && ml !== lane) continue;
    const prev = m.kind === 'release' ? releases[releases.indexOf(m) - 1]?.at ?? 0 : 0;
    items.push({ kind: 'mark', key: m.id, at: m.at, m, lane: ml, reports: m.kind === 'release' ? reports.filter((r) => r.at > prev && r.at <= m.at).length : 0 });
  }
  const days = new Map<number, PItem[]>();
  for (const it of items) {
    const d = midnight(Math.min(it.at, data.now));
    days.set(d, [...(days.get(d) ?? []), it]);
  }
  return [...days.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([day, list]) => {
      list.sort((a, b) => b.at - a.at);
      const out = list;
      return { day, items: out };
    });
}

function PhoneTimeline({ jobs, data, pid, zoom, group, choice, setChoice }: { jobs: Jobs; data: TLData; pid: string; zoom: Zoom; group: Group; choice: string; setChoice: (v: string) => void }) {
  const z = ZOOM[zoom];
  const start = data.now - z.back;
  const [lane, setLane] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const laneOf = (t: TLTask) => t.lanes?.[group] || 'No section';
  const shown = data.tasks.filter((t) => shownIn(t, start));
  const lanes = laneOrderByActivity(shown.map((t) => ({ lane: laneOf(t), end: t.end, active: t.state === 'active' })), data.now);
  const days = useMemo(() => phoneDays(data, start, laneOf, lane && lanes.includes(lane) ? lane : null), [data, start, lane, group, zoom]);
  const today = midnight(data.now);
  const laneLabel = (l: string) => l.replace(/^Unsorted · /, '');
  const metric = data.metric && data.metric.points.length ? data.metric : null;
  return (
    <div className="tlp">
      <div className="tlp-lanes" role="tablist">
        <button type="button" className={!lane ? 'chip on' : 'chip'} onClick={() => setLane(null)}>All lanes</button>
        {lanes.map((l) => (
          <button key={l} type="button" className={lane === l ? 'chip on' : 'chip'} onClick={() => setLane(l)}>{laneLabel(l)}</button>
        ))}
      </div>
      {metric ? <MetricCard m={metric} data={data} choice={choice} setChoice={setChoice} /> : data.metrics.length ? <MetricPick data={data} choice={choice} setChoice={setChoice} /> : null}
      {!days.length && <p className="muted">Nothing in this window.</p>}
      {days.map(({ day, items }) => (
        <section key={day} className="tlp-day">
          <h3 className="tlp-day-head">
            {weekdayDate(day)}
            {day === today && ' · today'}
            {day === today && <span className="tlp-now">Now</span>}
          </h3>
          <ul className="tlp-list">
            {items.map((it) => {
              if (it.kind === 'mark') {
                const m = it.m;
                const dec = m.kind === 'decision';
                const on = dec && open === it.key;
                return (
                  <li key={it.key} className={`tlp-row tlp-mark tlp-${m.kind}${on ? ' open' : ''}`}>
                    <i className="tlp-dot" />
                    <span className="tlp-text" {...(dec ? { role: 'button', tabIndex: 0, onClick: () => setOpen(on ? null : it.key), onKeyDown: (e: { key: string }) => e.key === 'Enter' && setOpen(on ? null : it.key) } : {})}>
                      <b>{m.kind === 'release' ? `⚑ Release ${m.title}` : m.kind === 'decision' ? m.title : m.kind === 'frame' ? `▭ ${m.title}` : `↗ ${m.title}`}</b>
                      <span className="tlp-meta">
                        {m.kind === 'release' ? `${it.reports} report${it.reports === 1 ? '' : 's'} since` : m.kind === 'decision' ? `Decision${it.lane ? ` · ${laneLabel(it.lane)}` : ''}` : m.kind === 'frame' ? 'Idea frame' : 'Asked by another project'} · {timeOfDay(m.at)}
                      </span>
                      {on && (
                        <span className="tlp-mark-open" onClick={(e) => e.stopPropagation()}>
                          {m.body && <span className="tlv-mark-body full">{decisionView(m, pid).text}</span>}
                          <span className="muted small">{dateTime(m.at)}</span>
                          <MarkLinks m={m} pid={pid} />
                        </span>
                      )}
                    </span>
                  </li>
                );
              }
              const t = it.t;
              const tone = toneOf(t);
              const spans = spansOf(t, 20 * MIN).length;
              const compact = !isOpen(t) && !t.needs && !t.previews_n && (t.work_ms ?? workMs(t)) < 30 * MIN;
              return (
                <li key={it.key} className={`tlp-row tlp-task tone-${tone}${compact ? ' compact' : ''}`}>
                  <i className="tlp-dot" />
                  <a className="tlp-tap" href={itemHref(pid, t)}>
                    <span className="tlp-text">
                      <b>{t.title}</b>
                      <span className="tlp-sub">{subLine(t, spans, data.now)}</span>
                      {(() => { const j = jobsOf(jobs, t.id); return <TaskJobs running={j.running} queued={j.queued} compact />; })()}
                      <span className="tlp-meta">
                        {laneLabel(it.lane)}
                        {t.asked_by && ` · ↗ asked by ${t.asked_by}`}
                      </span>
                    </span>
                  </a>
                  <PicStrip t={t} pid={pid} />
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}

function MetricCard({ m, data, choice, setChoice }: { m: MetricTrack; data: TLData; choice: string; setChoice: (v: string) => void }) {
  const s = metricSummary(m);
  const vals = m.points.map((p) => p.value).concat(m.target != null ? [m.target] : []);
  const lo = Math.min(...vals);
  const hi = Math.max(...vals);
  const pad = (hi - lo || Math.abs(hi) || 1) * 0.15;
  const t0 = m.points[0].at;
  const t1 = Math.max(data.now, m.points[m.points.length - 1].at);
  const px = (t: number) => 4 + ((t - t0) / Math.max(1, t1 - t0)) * 292;
  const py = (v: number) => 4 + (1 - (v - (lo - pad)) / (hi - lo + 2 * pad)) * 40;
  const last = m.points[m.points.length - 1];
  return (
    <div className="tlp-metric">
      <div className="tlp-metric-head">
        <span className="tlp-metric-name">
          {m.title} · {m.dashboard}
          <MetricPick data={data} choice={choice} setChoice={setChoice} />
        </span>
        <b>
          {fmtVal(s.last.value)}
          {s.unit}
          {m.points.length > 1 && <span className={s.worse ? 'tlv-worse' : 'tlv-mdelta'}> {s.delta >= 0 ? '+' : '−'}{fmtVal(Math.abs(s.delta))}</span>}
        </b>
      </div>
      <svg viewBox="0 0 300 48" preserveAspectRatio="none" className="tlp-spark" aria-hidden="true">
        {m.target != null && <line x1={0} x2={300} y1={py(m.target)} y2={py(m.target)} className="tlv-target" />}
        <polyline points={m.points.map((p) => `${px(p.at)},${py(p.value)}`).join(' ')} className="tlv-mline" vectorEffect="non-scaling-stroke" />
        <line x1={px(last.at)} x2={px(t1)} y1={py(last.value)} y2={py(last.value)} className="tlv-mline tlv-mhold" vectorEffect="non-scaling-stroke" />
      </svg>
    </div>
  );
}

// ---------- The view ----------

/** The first page's days (the default zoom's): what the first screen shows, with every open task. */
const FIRST_DAYS = 3;
/** The furthest back the timeline loads. */
const MAX_DAYS = 90;
type MetricPoint = MetricTrack['points'][number];
/** What is loaded of each project's timeline (by project and metric), kept across visits like useLive's cache. */
const pagesStore = new Map<string, Pages<TLTask, Marker, Thread, MetricPoint>>();

/**
 * The project's timeline: the first page live (useLive: refetched on the project's updates), merged with the older
 * pages loaded so far (tlpages.ts), loading more, a page at a time with a time cursor, until `want` days back are here.
 */
function useTimeline(pid: string, choice: string, want: number): { data: TLData | null; error: unknown } {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const metricQ = choice ? `&metric=${encodeURIComponent(choice)}` : '';
  const live = useLive<TLData>(`/api/projects/${pid}/timeline?days=${FIRST_DAYS}&tz=${encodeURIComponent(tz)}${metricQ}`, (m) => m.type === 'project' && m.projectId === pid);
  const key = `${pid}|${choice}`;
  let store = pagesStore.get(key);
  if (!store) pagesStore.set(key, (store = newPages()));
  const first = live.data;
  if (first && store.first !== first) {
    absorb(store, first);
    store.first = first;
  }
  const [, bump] = useReducer((n: number) => n + 1, 0);
  const loading = useRef('');
  useEffect(() => {
    const s = pagesStore.get(key);
    if (!first || !s || loading.current === key || Date.now() - s.failedAt < 30_000) return;
    const target = first.now - Math.min(MAX_DAYS, want) * DAY;
    if (s.from <= target + HOUR) return;
    const days = Math.min(MAX_DAYS, Math.max(1, Math.ceil((s.from - target) / DAY)));
    loading.current = key;
    api<TLPageData>(`/api/projects/${pid}/timeline?days=${days}&before=${Math.floor(s.from)}${metricQ}`)
      .then((p) => absorb(s, p))
      .catch(() => (s.failedAt = Date.now()))
      .finally(() => {
        if (loading.current === key) loading.current = '';
        bump();
      });
  });
  const rev = store.rev;
  const merged = useMemo((): TLData | null => {
    if (!first) return null;
    const m = mergedPages(store, first);
    return { ...first, from: m.from, days: Math.round((first.now - m.from) / DAY), tasks: m.tasks, markers: m.markers, threads: m.threads, metric: first.metric ? { ...first.metric, points: m.points } : null };
  }, [first, store, rev]);
  // Another metric's first load: what was drawn stays meanwhile.
  const last = useRef<{ pid: string; data: TLData } | null>(null);
  if (merged) last.current = { pid, data: merged };
  return { data: merged ?? (last.current?.pid === pid ? last.current.data : null), error: live.error };
}

/** `lead`: controls shown first in its controls row (Home's Timeline/Map switch). */
export function TimelineView({ s, lead }: { s: ProjectState; lead?: ReactNode }) {
  const pid = s.project.id;
  const [choice, setChoiceState] = useState<string>(() => localStorage.getItem(metricKey(pid)) ?? '');
  const setChoice = (v: string) => {
    localStorage.setItem(metricKey(pid), v);
    setChoiceState(v);
  };
  // How many days back to have loaded: the first page's, more as the lanes pan back (tlzoom.ts DAY_STEPS) or the day
  // list's zoom reaches further (useTimeline loads older pages; what is loaded stays drawn meanwhile).
  const [days, setDays] = useState(FIRST_DAYS);
  // The clock runs on between loads, so elapsed times and the now line move (the tick below re-renders each 30 s).
  const [clock, setClock] = useState(Date.now());
  // The zoom: a scale in px per hour, continuous between the presets (stored as a number; a preset name from before reads as its scale).
  const presets = Object.fromEntries(ZOOMS.map((id) => [id, ZOOM[id].pxPerHour])) as Record<Zoom, number>;
  const [pph, setPphState] = useState(() => readScale(localStorage.getItem(ZOOM_KEY), presets, ZOOM.d3.pxPerHour));
  const setPph = (v: number) => {
    localStorage.setItem(ZOOM_KEY, String(Math.round(v * 1000) / 1000));
    setPphState(v);
  };
  const [nowKey, setNowKey] = useState(0);
  const preset = presetAt(pph, presets);
  // The phone's list keeps whole presets: the nearest one.
  const zoom = preset ?? ZOOMS.reduce((a, b) => (Math.abs(Math.log(presets[b] / pph)) < Math.abs(Math.log(presets[a] / pph)) ? b : a));
  const [group, setGroupState] = useState<Group>(() => (['auto', 'spec', 'folders'].includes(localStorage.getItem(GROUP_KEY) ?? '') ? (localStorage.getItem(GROUP_KEY) as Group) : 'auto'));
  const setGroup = (g: Group) => {
    localStorage.setItem(GROUP_KEY, g);
    setGroupState(g);
  };
  const jobs: Jobs = { running: (s.jobs ?? []).filter(isJob), queued: s.job_queue ?? [] };
  const wide = useWide(721);
  const [view, setViewState] = useState<'lanes' | 'days'>(() => (localStorage.getItem(VIEW_KEY) === 'days' ? 'days' : 'lanes'));
  const setView = (v: 'lanes' | 'days') => {
    localStorage.setItem(VIEW_KEY, v);
    setViewState(v);
  };
  const lanesView = wide && view === 'lanes';
  const tl = useTimeline(pid, choice, Math.max(days, lanesView ? 0 : Math.round(ZOOM[zoom].back / DAY)));
  const served = tl.data;
  const data = useMemo(() => (served ? { ...served, now: Math.max(served.now, clock) } : null), [served, clock]);
  const error = served ? null : tl.error;
  // Nothing in the first days: look back a month before saying there is nothing.
  const empty = !!served && !served.tasks.length;
  useEffect(() => {
    if (empty) setDays((d) => Math.max(d, 31));
  }, [empty]);
  useEffect(() => {
    const i = setInterval(() => setClock(Date.now()), 30_000);
    return () => clearInterval(i);
  }, []);

  if (error) return <>{lead}<Empty title="Timeline unavailable">{String(error)}</Empty></>;
  if (!data || (!data.tasks.length && data.days < 30)) return <>{lead}<p className="muted">Loading the timeline…</p></>;
  if (!data.tasks.length) return <>{lead}<Empty title="No tasks in the last month" /></>;
  const pickPreset = (v: Zoom | '') => {
    if (!v) return;
    setPph(presets[v]);
    setNowKey((n) => n + 1);
  };
  const zoomChips = <Chips<Zoom | ''> value={lanesView ? preset ?? '' : zoom} onChange={pickPreset} options={ZOOMS.map((id) => ({ id, label: ZOOM[id].label }))} />;

  return (
    <div className="tl-view">
      <div className="tl-controls">
        {lead}
        {zoomChips}
        {lanesView && <button type="button" className="chip" onClick={() => setNowKey((n) => n + 1)}>Now</button>}
        {wide && <Chips value={group} onChange={setGroup} options={[{ id: 'auto', label: 'Auto lanes' }, { id: 'spec', label: 'Spec' }, { id: 'folders', label: 'Folders' }]} />}
        {wide && <MetricPick data={data} choice={choice} setChoice={setChoice} />}
        {wide && <Chips value={view} onChange={setView} options={[{ id: 'lanes', label: 'Lanes' }, { id: 'days', label: 'Days' }]} />}
      </div>
      {lanesView ? <DesktopTimeline jobs={jobs} data={data} pid={pid} pph={pph} setPph={setPph} nowKey={nowKey} group={group} onEarlier={(d) => setDays((cur) => Math.max(cur, d))} /> : <PhoneTimeline jobs={jobs} data={data} pid={pid} zoom={zoom} group={group} choice={choice} setChoice={setChoice} />}
      <Throughput data={data} />
    </div>
  );
}

/** Home's lower part (home.tsx): the timeline. */
export function HomeTimeline({ s }: { s: ProjectState }) {
  return (
    <section className="timeline-page home-timeline" aria-label="Timeline">
      <TimelineView s={s} />
    </section>
  );
}
