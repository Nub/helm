import { all, db, get, newId, now, run } from './db.ts';
import type { Row } from './db.ts';
import { touchProject } from './store.ts';
import { userZone, clockText } from './clock.ts';
import { addTaskMessage, createTask, getTask } from './tasks.ts';
import { setTouches } from './subagents.ts';
import { holdsNewWork } from './projectmode.ts';
import { HELM_WORK_NOTE } from './specadherence.ts';
import { linkDoc } from './spec.ts';

/**
 * Recurring tasks: work that repeats on a schedule. A template (title, description, check, touches, tier, Spec entry)
 * and a schedule (every N days, or weekly on a day, at a time of day in the user's zone). The runner's timer files a
 * fresh copy as Scheduled when it is due (Waiting while the project holds new work), and skips that turn while the
 * copy it filed last is still open. Set by the director (set_recurring) and paused or removed by the user (Work).
 */

db.exec(`CREATE TABLE IF NOT EXISTS recurring (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  check_how TEXT NOT NULL DEFAULT '',
  touches TEXT NOT NULL DEFAULT '[]',
  tier TEXT NOT NULL DEFAULT 'skilled',
  doc_id TEXT,
  every_days INTEGER,
  weekday INTEGER,
  at_time TEXT NOT NULL DEFAULT '09:00',
  next_at INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'active',
  last_task_id TEXT,
  last_filed_at INTEGER,
  last_skipped_at INTEGER,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS recurring_project ON recurring(project_id);
CREATE TABLE IF NOT EXISTS recurring_seeds (project_id TEXT NOT NULL, seed TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (project_id, seed));`);

const DAY = 86_400_000;
export const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
const WEEKDAY_NAME = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
export const TIERS = ['light', 'routine', 'skilled'] as const;

// ---------- wall-clock time in the user's zone ----------

type Wall = { y: number; mo: number; d: number; h: number; mi: number; wd: number };
const WD: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
function wallOf(ts: number, tz: string): Wall {
  const p: Record<string, string> = {};
  for (const x of new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', weekday: 'short', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' }).formatToParts(ts)) p[x.type] = x.value;
  return { y: +p.year, mo: +p.month, d: +p.day, h: +p.hour % 24, mi: +p.minute, wd: WD[p.weekday] };
}
/** The instant a wall-clock time in `tz` happens (a time skipped by a clock change falls an hour later). */
export function wallToEpoch(y: number, mo: number, d: number, h: number, mi: number, tz: string): number {
  const want = Date.UTC(y, mo - 1, d, h, mi);
  let t = want;
  for (let i = 0; i < 3; i++) {
    const w = wallOf(t, tz);
    const diff = want - Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi);
    if (!diff) break;
    t += diff;
  }
  return t;
}
const parseTime = (s: string) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
  return m && +m[1] < 24 && +m[2] < 60 ? { h: +m[1], mi: +m[2] } : null;
};
const parseDate = (s: string) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s.trim());
  return m ? { y: +m[1], mo: +m[2], d: +m[3] } : null;
};
/** The day `n` days after a calendar date (no zone: plain date arithmetic). */
const addDays = (y: number, mo: number, d: number, n: number) => {
  const x = new Date(Date.UTC(y, mo - 1, d + n));
  return { y: x.getUTCFullYear(), mo: x.getUTCMonth() + 1, d: x.getUTCDate(), wd: x.getUTCDay() };
};

type Schedule = { every_days: number | null; weekday: number | null; at_time: string };

/** The first time the schedule falls after `after`, counting from `anchor` (the last due time) for every N days. */
export function nextDue(s: Schedule, after: number, anchor?: number, tz = userZone()): number {
  const t = parseTime(s.at_time) ?? { h: 9, mi: 0 };
  if (s.weekday != null) {
    const w = wallOf(after, tz);
    for (let i = 0; i <= 8; i++) {
      const day = addDays(w.y, w.mo, w.d, i);
      if (day.wd !== s.weekday) continue;
      const at = wallToEpoch(day.y, day.mo, day.d, t.h, t.mi, tz);
      if (at > after) return at;
    }
  }
  const n = Math.max(1, s.every_days ?? 1);
  if (anchor != null) {
    const a = wallOf(anchor, tz);
    // Jump close first (whole periods), then step.
    let k = Math.max(1, Math.floor((after - anchor) / (n * DAY)));
    for (;;) {
      const day = addDays(a.y, a.mo, a.d, k * n);
      const at = wallToEpoch(day.y, day.mo, day.d, t.h, t.mi, tz);
      if (at > after) return at;
      k++;
    }
  }
  const w = wallOf(after, tz);
  for (let i = 0; ; i++) {
    const day = addDays(w.y, w.mo, w.d, i);
    const at = wallToEpoch(day.y, day.mo, day.d, t.h, t.mi, tz);
    if (at > after) return at;
  }
}

// ---------- text ----------

function timeText(at_time: string): string {
  const t = parseTime(at_time) ?? { h: 9, mi: 0 };
  return `${t.h % 12 || 12}:${String(t.mi).padStart(2, '0')} ${t.h < 12 ? 'am' : 'pm'}`;
}
export function scheduleText(r: Row): string {
  if (r.weekday != null) return `Weekly, ${WEEKDAY_NAME[Number(r.weekday)]} ${timeText(r.at_time)}`;
  const n = Number(r.every_days ?? 1);
  return `${n === 1 ? 'Daily' : `Every ${n} days`}, ${timeText(r.at_time)}`;
}
const touchesOf = (r: Row): string[] => {
  try {
    return JSON.parse(r.touches);
  } catch {
    return [];
  }
};

export function recurringView(r: Row) {
  const last = r.last_task_id ? getTask(r.last_task_id) : undefined;
  return {
    id: r.id,
    title: r.title,
    schedule: scheduleText(r),
    next_at: Number(r.next_at),
    state: r.state as 'active' | 'paused',
    tier: r.tier,
    last_task: last ? { id: last.id, state: last.state } : null,
  };
}
export const listRecurring = (projectId: string) => all('SELECT * FROM recurring WHERE project_id = ? ORDER BY next_at', projectId).map(recurringView);

export function recurringText(projectId: string): string {
  const rs = all('SELECT * FROM recurring WHERE project_id = ? ORDER BY next_at', projectId);
  if (!rs.length) return 'No recurring tasks on this project.';
  return rs
    .map((r) => `- ${r.title} [${r.id}]${r.state === 'paused' ? ' (paused)' : ''}: ${scheduleText(r)}, ${r.tier}; next ${clockText(Number(r.next_at))}${r.last_task_id ? `; last copy [[${r.last_task_id}]] (${getTask(r.last_task_id)?.state ?? 'gone'})` : ''}`)
    .join('\n');
}

// ---------- changes (the director's tool and the user's Work list) ----------

export type RecurringInput = {
  id?: string;
  title?: string;
  description?: string;
  check?: string;
  touches?: string[];
  tier?: (typeof TIERS)[number];
  doc?: string | null;
  every_days?: number;
  weekday?: (typeof WEEKDAYS)[number];
  time?: string;
  first_due?: string;
  state?: 'active' | 'paused';
  remove?: boolean;
};

/** Create, change, pause or remove a recurring task. Returns it (null when removed) or why not. */
export function setRecurring(projectId: string, i: RecurringInput, by: string, at = now()): { recurring: Row | null } | { error: string } {
  if (!get('SELECT id FROM projects WHERE id = ?', projectId)) return { error: 'No such project.' };
  const old = i.id ? get('SELECT * FROM recurring WHERE id = ? AND project_id = ?', i.id, projectId) : undefined;
  if (i.id && !old) return { error: `No recurring task "${i.id}" on this project.` };
  if (i.remove) {
    if (!old) return { error: 'Name the recurring task to remove (id).' };
    run('DELETE FROM recurring WHERE id = ?', old.id);
    touchProject(projectId);
    return { recurring: null };
  }
  const title = (i.title ?? old?.title ?? '').trim().slice(0, 140);
  if (!title) return { error: 'Give it a title.' };
  const description = (i.description ?? old?.description ?? '').trim();
  if (!description) return { error: 'Give it a description: the brief each copy carries.' };
  const touches = (i.touches ?? (old ? touchesOf(old) : [])).map((x) => x.trim()).filter(Boolean).slice(0, 12);
  if (!touches.length) return { error: 'List what each copy touches (files or globs): Scheduled work needs them.' };
  const tier = i.tier ?? old?.tier ?? 'skilled';
  if (!TIERS.includes(tier)) return { error: `tier is one of ${TIERS.join(', ')}.` };
  const doc = i.doc === undefined ? (old?.doc_id ?? null) : i.doc || null;
  if (doc && !get('SELECT id FROM docs WHERE id = ? AND project_id = ?', doc, projectId)) return { error: `No Spec entry with id ${doc}.` };
  // The schedule: weekly on a day, or every N days; a change of one clears the other.
  const scheduleGiven = i.weekday !== undefined || i.every_days !== undefined;
  const weekday = i.weekday !== undefined ? WEEKDAYS.indexOf(i.weekday) : i.every_days !== undefined ? null : (old?.weekday ?? null);
  const every_days = i.every_days !== undefined ? Math.round(i.every_days) : i.weekday !== undefined ? null : (old?.every_days ?? null);
  if (weekday == null && every_days == null) return { error: 'Give the schedule: weekday (weekly on that day) or every_days.' };
  if (every_days != null && (every_days < 1 || every_days > 365)) return { error: 'every_days is 1 to 365.' };
  const at_time = i.time ?? old?.at_time ?? '09:00';
  const tm = parseTime(at_time);
  if (!tm) return { error: 'time is HH:MM on a 24-hour clock, in the user\'s zone (e.g. "09:00").' };
  const sched = { every_days, weekday, at_time };
  let next: number;
  const state = i.state ?? old?.state ?? 'active';
  if (i.first_due) {
    const d = parseDate(i.first_due);
    if (!d) return { error: 'first_due is a date, YYYY-MM-DD.' };
    next = wallToEpoch(d.y, d.mo, d.d, tm.h, tm.mi, userZone());
    if (next <= at) return { error: 'first_due is in the past.' };
  } else if (!old || scheduleGiven || i.time !== undefined) next = nextDue(sched, at);
  // Resumed after its time passed: the next time from now, not a copy at once for the missed one.
  else if (state === 'active' && old.state === 'paused' && Number(old.next_at) <= at) next = nextDue(sched, at, Number(old.next_at));
  else next = Number(old.next_at);
  const fields = [title, description, (i.check ?? old?.check_how ?? '').trim(), JSON.stringify(touches), tier, doc, every_days, weekday, at_time, next, state, at];
  let id = old?.id;
  if (old) run('UPDATE recurring SET title = ?, description = ?, check_how = ?, touches = ?, tier = ?, doc_id = ?, every_days = ?, weekday = ?, at_time = ?, next_at = ?, state = ?, updated_at = ? WHERE id = ?', ...fields, old.id);
  else {
    id = newId('rec');
    run('INSERT INTO recurring (title, description, check_how, touches, tier, doc_id, every_days, weekday, at_time, next_at, state, updated_at, id, project_id, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', ...fields, id, projectId, by, at);
  }
  touchProject(projectId);
  return { recurring: get('SELECT * FROM recurring WHERE id = ?', id)! };
}

// ---------- filing ----------

let dispatch: (projectId: string) => void = () => {};
/** How filed copies reach a builder (the runner binds dispatch.ts; tests leave it a no-op). */
export const setRecurringDispatch = (f: (projectId: string) => void) => {
  dispatch = f;
};

const isOpen = (taskId: string | null) => {
  const t = taskId ? getTask(taskId) : undefined;
  return !!t && t.state !== 'done' && t.state !== 'dropped';
};

/** File one copy of `r` now: Scheduled (Waiting while the project holds new work), with its template. */
function fileCopy(r: Row, at: number): Row {
  const held = holdsNewWork(r.project_id);
  const t = createTask(r.project_id, { title: r.title, description: r.description, state: held ? 'waiting' : 'scheduled', doc_id: r.doc_id ?? null, origin: 'user', origin_note: HELM_WORK_NOTE }, { author: 'system', name: 'Helm' });
  setTouches(t.id, touchesOf(r));
  run('UPDATE tasks SET check_how = ?, tier = ?, tier_reason = ? WHERE id = ?', r.check_how || null, r.tier, 'set on its recurring schedule', t.id);
  if (r.doc_id) linkDoc(r.doc_id, t.id, 'implements');
  addTaskMessage(t, { author: 'system', name: 'Helm' }, `Filed by its recurring schedule (${scheduleText(r)}).${held ? ' Added as Waiting: the project is not running. Schedule it once you resume.' : ''}`, 'state');
  run('UPDATE recurring SET last_task_id = ?, last_filed_at = ?, updated_at = ? WHERE id = ?', t.id, at, at, r.id);
  if (!held) dispatch(r.project_id);
  return getTask(t.id)!;
}

/**
 * Every active recurring task whose time has come: a copy is filed, or the turn is skipped while the last copy is
 * still open. Either way its next time moves on (a missed turn is not made up). Returns what was filed and skipped.
 */
export function checkRecurring(at = now()): { filed: string[]; skipped: string[] } {
  const filed: string[] = [];
  const skipped: string[] = [];
  for (const r of all("SELECT r.* FROM recurring r JOIN projects p ON p.id = r.project_id WHERE r.state = 'active' AND r.next_at <= ? AND p.archived = 0", at)) {
    try {
      const next = nextDue(r as unknown as Schedule, at, Number(r.next_at));
      if (isOpen(r.last_task_id)) {
        run('UPDATE recurring SET next_at = ?, last_skipped_at = ?, updated_at = ? WHERE id = ?', next, at, at, r.id);
        skipped.push(r.id);
      } else {
        const t = fileCopy(r, at);
        run('UPDATE recurring SET next_at = ? WHERE id = ?', next, r.id);
        filed.push(t.id);
      }
      touchProject(r.project_id);
    } catch (err) {
      console.error(`Recurring ${r.id}:`, err);
    }
  }
  return { filed, skipped };
}

// ---------- the weekly review, moved from its watch ----------

const REVIEW_WATCH = 'Weekly performance review due';
/**
 * Once per project: the director's watch "Weekly performance review due" (a command watch the user declined) becomes
 * a recurring Skilled task, weekly on Wednesday at 9:00 am, first due Dec 9 2026 (or a week from now if that passed),
 * with the watch's brief; the watch is removed.
 */
export function migrateReviewWatch(at = now()): number {
  let n = 0;
  if (!get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'watches'")) return 0;
  for (const w of all("SELECT * FROM watches WHERE name = ? AND project_id NOT IN (SELECT project_id FROM recurring_seeds WHERE seed = 'weekly_review')", REVIEW_WATCH)) {
    run("INSERT OR IGNORE INTO recurring_seeds (project_id, seed, at) VALUES (?, 'weekly_review', ?)", w.project_id, at);
    const brief = String(w.then_note || '')
      .replace(/^Schedule the weekly performance review task \(Skilled\):\s*/i, '')
      .replace(/;\s*then `touch [^`]*`\.?$/, '.')
      .replace(/\b(pv_[0-9a-z]+)\b/g, '[[$1]]')
      .trim();
    const first = wallToEpoch(2026, 12, 9, 9, 0, userZone()) > at ? '2026-12-09' : undefined;
    const res = setRecurring(
      w.project_id,
      {
        title: 'Weekly performance review',
        description: `## Features\n- ${brief.charAt(0).toUpperCase()}${brief.slice(1)}\n\n## Done when\n1. A report compares this week with last on each count, says what moved, and proposes changes for the user to accept.`,
        check: 'The review report is posted as a preview, with this week against last.',
        touches: ['(read-only review)'],
        tier: 'skilled',
        weekday: 'wed',
        time: '09:00',
        first_due: first,
      },
      'Helm',
      at,
    );
    if ('error' in res) {
      console.error(`Recurring: the weekly review in ${w.project_id} was not moved: ${res.error}`);
      continue;
    }
    run('DELETE FROM watches WHERE id = ?', w.id);
    touchProject(w.project_id);
    n++;
  }
  return n;
}

// ---------- the runner's timer ----------

let timer: NodeJS.Timeout | null = null;
export function startRecurring() {
  if (timer) return;
  checkRecurring();
  timer = setInterval(() => checkRecurring(), 60_000);
  timer.unref?.();
}
export function stopRecurring() {
  if (timer) clearInterval(timer);
  timer = null;
}
