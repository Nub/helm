import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { api } from './api';
import type { TaskDetail, TimelineItem } from './api';

/**
 * A task's or discussion's thread in pages (server/tasks.ts timelinePage). GET /api/tasks/:id brings the newest page;
 * Earlier fetches the page before the oldest loaded one (/timeline?before=cursor). Every item seen is kept, so a live
 * refetch of the newest page adds to the older pages rather than replacing them, and items that slid off the newest
 * page while the thread was open stay. Cursors are places in the thread, so new items never shift the older pages.
 */
export type Earlier = { more: number; loading: boolean; error: string; load: () => Promise<void> };

type Store = { id: string | null; items: Map<string, TimelineItem>; cursor: string | null | undefined; total: number; detail: TaskDetail | null; rev: number };

/** Thread order, the server's: by time, then by key in plain string order. */
const byPlace = (a: TimelineItem, b: TimelineItem) => a.ts - b.ts || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

export function useThreadPages(detail: TaskDetail | null | undefined): { items: TimelineItem[]; earlier: Earlier | null } {
  const store = useRef<Store>({ id: null, items: new Map(), cursor: undefined, total: 0, detail: null, rev: 0 });
  const [, bump] = useReducer((n: number) => n + 1, 0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const busy = useRef(false);
  useEffect(() => onExpanded(bump), []);

  // Fold the newest page in once per fetch (the same object again changes nothing).
  const id = detail?.task.id ?? null;
  let s = store.current;
  if (s.id !== id) s = store.current = { id, items: new Map(), cursor: undefined, total: 0, detail: null, rev: s.rev + 1 };
  if (detail && s.detail !== detail) {
    for (const i of detail.timeline) s.items.set(i.key, i);
    // The first page's cursor: everything newer than it is held from then on.
    if (s.cursor === undefined) s.cursor = detail.timeline_cursor ?? null;
    s.total = detail.timeline_total ?? s.items.size;
    s.detail = detail;
    s.rev++;
  }

  const load = useCallback(async () => {
    const st = store.current;
    if (!st.id || !st.cursor || busy.current) return;
    busy.current = true;
    setLoading(true);
    setError('');
    try {
      const r = await api<{ items: TimelineItem[]; cursor: string | null; total: number }>(`/api/tasks/${st.id}/timeline?before=${encodeURIComponent(st.cursor)}&limit=30`);
      if (store.current !== st) return;
      // An item also on the newest page keeps that (fresher) copy.
      for (const i of r.items) if (!st.items.has(i.key)) st.items.set(i.key, i);
      st.cursor = r.cursor;
      st.total = r.total;
      st.rev++;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      busy.current = false;
      setLoading(false);
    }
  }, []);

  const rev = s.rev;
  const items = useMemo(() => [...store.current.items.values()].map(expandedItem).sort(byPlace), [rev, expandedRev]);
  const earlier = s.cursor ? { more: Math.max(0, s.total - s.items.size), loading, error, load } : null;
  return { items, earlier };
}

// ---------- long items: "Show all" ----------

const expanded = new Map<string, TimelineItem>();
const listeners = new Set<() => void>();
let expandedRev = 0;
const onExpanded = (f: () => void) => {
  listeners.add(f);
  return () => void listeners.delete(f);
};

/** The whole item in place of a cut one, once the user asked for it. */
export const expandedItem = (i: TimelineItem): TimelineItem => (i.truncated && i.full ? (expanded.get(i.full) ?? i) : i);

/** Under an item a page cut to its first 8,000 characters: fetches the whole one and shows it in place. */
export function ShowAll({ path }: { path: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const show = async () => {
    setBusy(true);
    setError('');
    try {
      const r = await api<{ item: TimelineItem }>(path);
      expanded.set(path, { ...r.item, truncated: false });
      expandedRev++;
      for (const f of listeners) f();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };
  return (
    <div className="msg-showall">
      <button type="button" className="btn small quiet" disabled={busy} onClick={() => void show()}>
        {busy ? 'Loading…' : 'Show all'}
      </button>
      <span className="muted small"> Long: only the start is shown.</span>
      {error && <span className="error-text small"> {error}</span>}
    </div>
  );
}
