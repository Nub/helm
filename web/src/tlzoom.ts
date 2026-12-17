/**
 * Pan and zoom of the Timeline's lane view (timeline.tsx DesktopTimeline), as pure functions: the scale is px per hour,
 * continuous between the presets' range, and the view is the scroller's scrollLeft over a canvas that starts at the
 * loaded data's `from`. Tests: web/test/tlzoom.test.ts.
 */

/** The presets' range: Month (1.6 px/h) to Day (64 px/h). */
export const MIN_PPH = 1.6;
export const MAX_PPH = 64;
/** How many days the view loads, in turn, as it is panned back past what it has (the API's limit is 90). */
export const DAY_STEPS = [7, 14, 31, 62, 90];

export type View = { pph: number; scroll: number };
/** The canvas: `hours` of time from the loaded start, plus `extra` px after it; `width` is the scroller's visible width; `folds` the quiet stretches drawn as thin bands. */
export type Geo = { hours: number; extra: number; width: number; folds?: Fold[] };

/** A quiet stretch folded into a thin band: `a`..`b` in hours from the loaded start. */
export type Fold = { a: number; b: number };
/** A stretch with no task active and no marker longer than this (hours) folds. */
export const QUIET_H = 3;
/** The px a fold takes (less when the stretch itself would be narrower at this scale). */
export const FOLD_W = 30;
/** Hours of quiet kept on each side of a fold, so the work beside it keeps its edges. */
export const FOLD_PAD = 0.5;

/**
 * The quiet stretches of `from`..`to` (hours): what no busy interval (or point, [t, t]) covers for longer than `min`,
 * less `pad` at each end (none at `from` and `to` themselves). Sorted, never overlapping.
 */
export function quietGaps(busy: [number, number][], from: number, to: number, min = QUIET_H, pad = FOLD_PAD): Fold[] {
  const out: Fold[] = [];
  let at = from;
  const take = (end: number) => {
    const a = at === from ? from : at + pad;
    const b = end === to ? to : end - pad;
    if (end - at > min && b > a) out.push({ a, b });
  };
  for (const [s, e] of [...busy].sort((x, y) => x[0] - y[0])) {
    if (e < from || s > to) continue;
    if (s > at) take(Math.min(s, to));
    at = Math.max(at, e);
  }
  if (to > at) take(to);
  return out;
}

const foldW = (f: Fold, pph: number) => Math.min(FOLD_W, (f.b - f.a) * pph);

/** The x (px from the canvas start) of `h` hours at this scale, each fold drawn as a band FOLD_W wide. */
export function foldX(h: number, pph: number, folds: Fold[] = []): number {
  let cut = 0;
  for (const f of folds) {
    if (h <= f.a) break;
    const w = foldW(f, pph);
    if (h < f.b) return f.a * pph - cut + ((h - f.a) / (f.b - f.a)) * w;
    cut += (f.b - f.a) * pph - w;
  }
  return h * pph - cut;
}

/** The hours at `x` px: foldX's inverse. */
export function foldHour(x: number, pph: number, folds: Fold[] = []): number {
  let cut = 0;
  for (const f of folds) {
    const xa = f.a * pph - cut;
    if (x <= xa) break;
    const w = foldW(f, pph);
    if (x < xa + w) return f.a + ((x - xa) / w) * (f.b - f.a);
    cut += (f.b - f.a) * pph - w;
  }
  return (x + cut) / pph;
}

/** Where a fold's band is drawn: its left edge and width in px. */
export const foldBand = (f: Fold, pph: number, folds: Fold[]) => ({ x: foldX(f.a, pph, folds), w: foldW(f, pph) });

/** A fold's length in words: "40 min", "5 h", "2 days". */
export function quietLabel(hours: number): string {
  if (hours < 1) return `${Math.round(hours * 60)} min`;
  if (hours < 36) return `${Math.round(hours)} h`;
  const d = Math.round(hours / 24);
  return `${d} day${d === 1 ? '' : 's'}`;
}

/** The largest scale in the presets' range at which `fits` holds (px grow with the scale), or the smallest. */
function widest(fits: (pph: number) => boolean): number {
  if (fits(MAX_PPH)) return MAX_PPH;
  if (!fits(MIN_PPH)) return MIN_PPH;
  let a = MIN_PPH;
  let b = MAX_PPH;
  for (let i = 0; i < 40; i++) {
    const m = Math.sqrt(a * b);
    if (fits(m)) a = m;
    else b = m;
  }
  return a;
}

export const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
export const clampScale = (pph: number) => clamp(Number.isFinite(pph) ? pph : MIN_PPH, MIN_PPH, MAX_PPH);

/** The scroll position kept inside the canvas at this scale (the left edge is the loaded start: no panning past it). */
export function clampScroll(scroll: number, pph: number, g: Geo): number {
  return clamp(scroll, 0, Math.max(0, foldX(g.hours, pph, g.folds) + g.extra - g.width));
}

/** Zoom by `factor` around `at` px from the scroller's left edge: the time under that point stays under it. */
export function zoomAt(v: View, at: number, factor: number, g: Geo): View {
  const pph = clampScale(v.pph * factor);
  const hoursAt = foldHour(v.scroll + at, v.pph, g.folds);
  return { pph, scroll: clampScroll(foldX(hoursAt, pph, g.folds) - at, pph, g) };
}

/** A two-finger pinch: zoom by how far the fingers spread around where they started, and pan by how far their centre moved. */
export function pinch(start: View, mid0: number, d0: number, mid: number, d: number, g: Geo): View {
  const z = zoomAt(start, mid0, d0 > 0 ? d / d0 : 1, g);
  return { pph: z.pph, scroll: clampScroll(z.scroll - (mid - mid0), z.pph, g) };
}

/** The zoom factor for one wheel event (ctrl+wheel, or a trackpad pinch, which browsers send as one). */
export function wheelFactor(deltaY: number, deltaMode = 0): number {
  const px = deltaMode === 1 ? deltaY * 16 : deltaMode === 2 ? deltaY * 400 : deltaY;
  return Math.exp(-clamp(px, -200, 200) * 0.01);
}

/** The preset a scale is (within 3%), so its chip shows as chosen; null between presets. */
export function presetAt<K extends string>(pph: number, presets: Record<K, number>): K | null {
  for (const k of Object.keys(presets) as K[]) if (Math.abs(pph / presets[k] - 1) < 0.03) return k;
  return null;
}

/** The stored zoom: a scale, or a preset's name from before zoom was continuous. */
export function readScale(stored: string | null, presets: Record<string, number>, fallback: number): number {
  if (stored && stored in presets) return presets[stored];
  const n = Number(stored);
  return stored && Number.isFinite(n) && n > 0 ? clampScale(n) : fallback;
}

/** How many days to load next when the view nears the loaded start (within one screen), or null to stay. */
export function earlierDays(scroll: number, width: number, days: number): number | null {
  if (scroll > width) return null;
  return DAY_STEPS.find((d) => d > days) ?? null;
}

/** The scroll that keeps the same time at the left edge after the loaded start moved earlier by `hoursAdded`; `before` the folds then, `folds` now (in the new hours). */
export function shiftForEarlier(scroll: number, hoursAdded: number, pph: number, before: Fold[] = [], folds: Fold[] = []): number {
  return foldX(foldHour(scroll, pph, before) + hoursAdded, pph, folds);
}

/** A pointer moved this far is a drag, not a click. */
export const DRAG_SLOP = 5;
export const isDrag = (dx: number, dy = 0) => Math.hypot(dx, dy) > DRAG_SLOP;

/**
 * Whether a ctrl+wheel event is a trackpad pinch (browsers send a pinch as ctrl+wheel) rather than a mouse wheel with
 * ctrl held: a mouse notch comes in lines or pages, or as a whole number of px of 40 or more; a pinch in small, usually
 * fractional, px steps, often with sideways movement.
 */
export function isPinchWheel(e: { ctrlKey: boolean; deltaX: number; deltaY: number; deltaMode: number }): boolean {
  if (!e.ctrlKey || e.deltaMode !== 0) return false;
  if (e.deltaX !== 0) return true;
  return !(Number.isInteger(e.deltaY) && Math.abs(e.deltaY) >= 40);
}

/** The −/+ buttons: one step is this factor. */
export const STEP = 1.6;

/** A tile to stack in a lane: its extent in px, its task's importance (higher first) and how recent it is. */
export type Stackable = { id: string; left: number; x2: number; importance: number; recent: number };

/**
 * Stack a lane's tiles in at most `max` rows: the most important first (then the most recent), each in the first row
 * where it overlaps nothing (`gap` px apart). Those that find no row are folded: runs of them whose +N chips (`chipW`
 * px wide) would touch become one group, placed at its first tile's left edge. Returns each stacked tile's row and the
 * groups in time order.
 */
export function stackRows(items: Stackable[], max: number, gap: number, chipW: number): { rows: Map<string, number>; used: number; groups: { x1: number; ids: string[] }[] } {
  const order = [...items].sort((a, b) => b.importance - a.importance || b.recent - a.recent || a.left - b.left);
  const taken: [number, number][][] = [];
  const rows = new Map<string, number>();
  const over: Stackable[] = [];
  for (const it of order) {
    let r = -1;
    for (let i = 0; i < max; i++) {
      const row = (taken[i] ??= []);
      if (row.every(([a, b]) => it.x2 + gap <= a || it.left >= b + gap)) {
        r = i;
        break;
      }
    }
    if (r < 0) {
      over.push(it);
      continue;
    }
    taken[r].push([it.left, it.x2]);
    rows.set(it.id, r);
  }
  const groups: { x1: number; ids: string[] }[] = [];
  for (const it of over.sort((a, b) => a.left - b.left)) {
    const g = groups[groups.length - 1];
    if (g && it.left < g.x1 + chipW + gap) g.ids.push(it.id);
    else groups.push({ x1: it.left, ids: [it.id] });
  }
  return { rows, used: taken.filter((r) => r.length).length, groups };
}

/**
 * The view that fits a selection: centred on `centre` (hours from the loaded start) and zoomed so `lo`..`hi` (hours)
 * fit on both sides with `pad` px to spare, as close as the scale range allows.
 */
export function fitView(centre: number, lo: number, hi: number, g: Geo, pad = 60): View {
  const x = (h: number, pph: number) => foldX(h, pph, g.folds);
  const l = Math.min(lo, centre - 0.25);
  const h = Math.max(hi, centre + 0.25);
  const pph = widest((s) => Math.max(x(centre, s) - x(l, s), x(h, s) - x(centre, s)) <= g.width / 2 - pad);
  return { pph, scroll: clampScroll(x(centre, pph) - g.width / 2, pph, g) };
}

/** The view that opens on the `span` hours up to `now` (hours from the loaded start), with `right` px clear right of now. */
export function openView(now: number, span: number, g: Geo, right: number): View {
  const room = g.width - right;
  const pph = widest((s) => foldX(now, s, g.folds) - foldX(Math.max(0, now - span), s, g.folds) <= room);
  return { pph, scroll: clampScroll(foldX(now, pph, g.folds) - room, pph, g) };
}

/** A step of the animation from view `a` to `b` at `t` (0..1, eased): the scale moves evenly in log, the centre evenly in time. */
export function tween(a: View, b: View, t: number, g: Geo): View {
  const e = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
  const ca = foldHour(a.scroll + g.width / 2, a.pph, g.folds);
  const cb = foldHour(b.scroll + g.width / 2, b.pph, g.folds);
  const pph = a.pph * Math.pow(b.pph / a.pph, e);
  return { pph, scroll: t >= 1 ? b.scroll : clampScroll(foldX(ca + (cb - ca) * e, pph, g.folds) - g.width / 2, pph, g) };
}

/** Lanes by activity: lanes with a running task first, then by their latest task activity (end, or now while open), newest first; ties by name. */
export function laneOrderByActivity(tasks: { lane: string; end: number | null; active: boolean }[], now: number): string[] {
  return laneGroups(tasks, now, Infinity).recent;
}

/** Lanes with nothing since this long ago (ms) fold into one Older row. */
export const OLDER_MS = 7 * 24 * 3600_000;

/** laneOrderByActivity, split: `older` the lanes with no running task and no activity in `olderMs`, in the same order. */
export function laneGroups(tasks: { lane: string; end: number | null; active: boolean }[], now: number, olderMs = OLDER_MS): { recent: string[]; older: string[] } {
  const info = new Map<string, { active: boolean; latest: number }>();
  for (const t of tasks) {
    const i = info.get(t.lane) ?? { active: false, latest: -Infinity };
    i.active ||= t.active;
    i.latest = Math.max(i.latest, t.end ?? now);
    info.set(t.lane, i);
  }
  const order = [...info.keys()].sort((a, b) => {
    const x = info.get(a)!, y = info.get(b)!;
    return Number(y.active) - Number(x.active) || y.latest - x.latest || a.localeCompare(b, undefined, { numeric: true });
  });
  const old = (l: string) => !info.get(l)!.active && info.get(l)!.latest < now - olderMs;
  return { recent: order.filter((l) => !old(l)), older: order.filter(old) };
}
