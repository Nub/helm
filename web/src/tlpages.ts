/**
 * The project timeline's pages as one (server/timeline.ts projectTimeline): the first page (recent days, every open
 * task, the charts' numbers), refetched on every live update, and the older pages the page loads as the user goes back
 * in time (`before`: a time, the `from` of what is loaded). Closed tasks from every fetch are kept, so a refetched
 * first page whose window has moved on leaves no gap; the newest first page wins for every task it holds.
 */

type PTask = { id: string; state: string; home?: string };
type PMarker = { kind: string; id: string; at: number };
type PThread = { id: string; title: string; tasks: string[] };
type PPoint = { at: number };
export type TLPage<T extends PTask, M extends PMarker, Th extends PThread, P extends PPoint> = { from: number; tasks: T[]; markers: M[]; threads: Th[]; metric: { points: P[] } | null };

export type Pages<T extends PTask, M extends PMarker, Th extends PThread, P extends PPoint> = {
  /** The earliest time loaded: everything that ended since is here. */
  from: number;
  closed: Map<string, T>;
  markers: Map<string, M>;
  threads: Map<string, Th>;
  points: Map<number, P>;
  /** Bumped on every change, for memos. */
  rev: number;
  /** The last first page taken in, and when an older page last failed (not retried for a while). */
  first: object | null;
  failedAt: number;
};

export function newPages<T extends PTask, M extends PMarker, Th extends PThread, P extends PPoint>(): Pages<T, M, Th, P> {
  return { from: Infinity, closed: new Map(), markers: new Map(), threads: new Map(), points: new Map(), rev: 0, first: null, failedAt: 0 };
}

const closed = (t: PTask) => !t.home && (t.state === 'done' || t.state === 'dropped');

/** Take a page in (first or older). */
export function absorb<T extends PTask, M extends PMarker, Th extends PThread, P extends PPoint>(s: Pages<T, M, Th, P>, page: TLPage<T, M, Th, P>) {
  s.from = Math.min(s.from, page.from);
  for (const t of page.tasks) {
    if (closed(t)) s.closed.set(t.id, t);
    else s.closed.delete(t.id);
  }
  for (const m of page.markers) s.markers.set(`${m.kind}:${m.id}`, m);
  for (const th of page.threads) {
    const had = s.threads.get(th.id);
    s.threads.set(th.id, had ? { ...th, tasks: [...new Set([...th.tasks, ...had.tasks])] } : th);
  }
  for (const p of page.metric?.points ?? []) s.points.set(p.at, p);
  s.rev++;
}

/** The first page with everything older that is loaded. */
export function mergedPages<T extends PTask, M extends PMarker, Th extends PThread, P extends PPoint>(s: Pages<T, M, Th, P>, first: TLPage<T, M, Th, P>) {
  const ids = new Set(first.tasks.map((t) => t.id));
  return {
    from: Math.min(s.from, first.from),
    tasks: [...first.tasks, ...[...s.closed.values()].filter((t) => !ids.has(t.id))],
    markers: [...s.markers.values()].sort((a, b) => a.at - b.at),
    threads: [...s.threads.values()],
    points: [...s.points.values()].sort((a, b) => a.at - b.at),
  };
}
