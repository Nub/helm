import { all, get, newId, now, run, tx } from './db.ts';
import type { Row } from './db.ts';
import { doneWhenItems, doneWhenTicks } from './donewhen.ts';
import { pathText, sectionTree, walkTree } from './sections.ts';

/**
 * The Project map: the Timeline page's Map view (web/src/map.tsx). Spec sections are regions in reading order, a
 * grid of columns ending left of x 0; entries are cards inside them; each task
 * is a live tile under the entry it implements, open ones in queue order, then done ones newest first. Tasks linked to
 * no entry on the map sit in an "Unlinked" region. The layout is a pure function of those lists (layoutMap), so it is
 * the same on every load; dragging an entry or a tile pins it (map_pins), and an entry's unpinned tiles move with it.
 * Auto-arrange clears the pins. Arrows (idea_arrows) join two items: entries or tasks. Done tasks
 * older than the since-filter (map_prefs) are left out; those done in the last 24 h are marked recent.
 */

export const SINCE = { '1d': 86_400_000, '7d': 7 * 86_400_000, all: Infinity } as const;
export type Since = keyof typeof SINCE;
export const DEFAULT_SINCE: Since = '7d';
export const RECENT_MS = 86_400_000;
export const LIMITS = { arrows: 1000 };

/** Sizes in canvas units. */
export const L = {
  colW: 300,
  colGap: 40,
  rowGap: 56,
  cols: 5,
  pad: 16,
  head: 40,
  entryW: 268,
  entryH: 88,
  tileW: 252,
  tileH: 92,
  indent: 16,
  gap: 12,
  groupGap: 28,
  /** The map's right edge: the Ideas board starts at x 0. */
  right: -120,
  top: 0,
};

export type Box = { x: number; y: number; w: number; h: number };
export type LayoutInput = {
  regions: { id: string; title: string; entries: string[] }[];
  /** Each entry's tiles in order. */
  tiles: Map<string, string[]>;
  /** Entries drawn without a card (the Unlinked region's): their tiles start where the card would be. */
  cardless?: Set<string>;
};
export type Layout = {
  regions: (Box & { id: string; title: string })[];
  entries: Map<string, Box & { pinned: boolean }>;
  tiles: Map<string, Box & { pinned: boolean; entry: string }>;
};

/**
 * Where everything goes: regions in rows of `L.cols` columns, the grid's right edge at `L.right`; in a region each
 * entry with its tiles stacked under it, indented. A region with no entry cards (Unlinked) is a full-width grid below. Regions are sized from the automatic places; pins then move an
 * entry (and the tiles under it that are not pinned themselves) or a tile.
 */
export function layoutMap(input: LayoutInput, pins: Map<string, { x: number; y: number }> = new Map()): Layout {
  const cardless = input.cardless ?? new Set<string>();
  // Regions of entries are columns; a region holding only cardless entries (Unlinked) is a full-width row below them.
  const columns = input.regions.filter((r) => r.entries.some((e) => !cardless.has(e)));
  const wide = input.regions.filter((r) => !columns.includes(r));
  const n = columns.length;
  const cols = n ? Math.min(L.cols, n) : 3;
  const width = cols * L.colW + (cols - 1) * L.colGap;
  const x0 = L.right - width;
  const regions: Layout['regions'] = [];
  const entries: Layout['entries'] = new Map();
  const tiles: Layout['tiles'] = new Map();
  let rowTop = L.top;
  for (let r = 0; r * cols < n; r++) {
    let rowH = 0;
    for (let c = 0; c < cols && r * cols + c < n; c++) {
      const reg = columns[r * cols + c];
      const x = x0 + c * (L.colW + L.colGap);
      let y = rowTop + L.head;
      for (const e of reg.entries) {
        if (cardless.has(e)) y -= L.gap;
        else {
          entries.set(e, { x: x + L.pad, y, w: L.entryW, h: L.entryH, pinned: false });
          y += L.entryH;
        }
        for (const t of input.tiles.get(e) ?? []) {
          y += L.gap;
          tiles.set(t, { x: x + L.pad + (cardless.has(e) ? 0 : L.indent), y, w: L.tileW, h: L.tileH, pinned: false, entry: e });
          y += L.tileH;
        }
        y += L.groupGap;
      }
      const h = Math.max(L.head + L.pad * 2, y - rowTop - L.groupGap + L.pad);
      regions.push({ id: reg.id, title: reg.title, x, y: rowTop, w: L.colW, h });
      rowH = Math.max(rowH, h);
    }
    rowTop += rowH + L.rowGap;
  }
  // Full-width rows: tiles fill a grid, left to right, in order.
  const perRow = Math.max(1, Math.floor((width - L.pad * 2 + L.gap) / (L.tileW + L.gap)));
  for (const reg of wide) {
    const list = reg.entries.flatMap((e) => (input.tiles.get(e) ?? []).map((t) => ({ t, e })));
    list.forEach(({ t, e }, i) => {
      tiles.set(t, { x: x0 + L.pad + (i % perRow) * (L.tileW + L.gap), y: rowTop + L.head + Math.floor(i / perRow) * (L.tileH + L.gap), w: L.tileW, h: L.tileH, pinned: false, entry: e });
    });
    const h = L.head + Math.max(1, Math.ceil(list.length / perRow)) * (L.tileH + L.gap) - L.gap + L.pad;
    regions.push({ id: reg.id, title: reg.title, x: x0, y: rowTop, w: width, h });
    rowTop += h + L.rowGap;
  }
  for (const [id, e] of entries) {
    const p = pins.get(id);
    if (!p) continue;
    const dx = p.x - e.x;
    const dy = p.y - e.y;
    entries.set(id, { ...e, x: p.x, y: p.y, pinned: true });
    for (const [tid, t] of tiles) if (t.entry === id && !pins.has(tid)) tiles.set(tid, { ...t, x: t.x + dx, y: t.y + dy });
  }
  for (const [id, t] of tiles) {
    const p = pins.get(id);
    if (p) tiles.set(id, { ...t, x: p.x, y: p.y, pinned: true });
  }
  return { regions, entries, tiles };
}

// ---------- reading the project ----------

const FINISHED = ['done', 'dropped'];
/** The Spec page's order of entries within a section (web/src/spec.tsx sortEntries). */
const byReading = (a: Row, b: Row) =>
  Number(FINISHED.includes(a.status)) - Number(FINISHED.includes(b.status)) ||
  b.importance - a.importance ||
  (a.importance_rank ?? 1e9) - (b.importance_rank ?? 1e9) ||
  String(a.title).localeCompare(String(b.title));

export const UNLINKED = 'unlinked';
export const NO_SECTION = 'nosection';

export function getSince(projectId: string): Since {
  const s = get('SELECT since FROM map_prefs WHERE project_id = ?', projectId)?.since;
  return s in SINCE ? (s as Since) : DEFAULT_SINCE;
}
export function setSince(projectId: string, since: unknown): Since | { error: string } {
  if (typeof since !== 'string' || !(since in SINCE)) return { error: `since must be one of ${Object.keys(SINCE).join(', ')}.` };
  run('INSERT INTO map_prefs (project_id, since) VALUES (?, ?) ON CONFLICT(project_id) DO UPDATE SET since = excluded.since', projectId, since);
  return since as Since;
}

export const pinsOf = (projectId: string) =>
  new Map(all('SELECT item_id, x, y FROM map_pins WHERE project_id = ?', projectId).map((p) => [p.item_id as string, { x: p.x as number, y: p.y as number }]));

const isEntry = (projectId: string, id: string) => !!get("SELECT 1 AS x FROM docs WHERE id = ? AND project_id = ? AND kind IN ('entry','goal','design')", id, projectId);
const isTask = (projectId: string, id: string) => !!get("SELECT 1 AS x FROM tasks WHERE id = ? AND project_id = ? AND kind = 'task'", id, projectId);

/** Pin an entry or a task where the user dropped it. */
export function setPin(projectId: string, itemId: string, x: unknown, y: unknown): { ok: true } | { error: string } {
  if (!isEntry(projectId, itemId) && !isTask(projectId, itemId)) return { error: 'Only Spec entries and tasks are pinned on the map.' };
  const nx = Number(x);
  const ny = Number(y);
  if (!Number.isFinite(nx) || !Number.isFinite(ny) || Math.abs(nx) > 1_000_000 || Math.abs(ny) > 1_000_000) return { error: 'x and y must be numbers.' };
  run(
    'INSERT INTO map_pins (project_id, item_id, x, y, updated_at) VALUES (?,?,?,?,?) ON CONFLICT(project_id, item_id) DO UPDATE SET x = excluded.x, y = excluded.y, updated_at = excluded.updated_at',
    projectId, itemId, Math.round(nx), Math.round(ny), now(),
  );
  return { ok: true };
}

/** Auto-arrange: every entry and tile back to its automatic place. Returns how many pins were cleared. */
export function clearPins(projectId: string): number {
  return Number(run('DELETE FROM map_pins WHERE project_id = ?', projectId).changes);
}

/** Whether an id names something on this project's canvas: a card, a frame, a Spec entry or a task. */
export function canvasItem(projectId: string, id: string): boolean {
  return (
    !!get('SELECT 1 AS x FROM idea_cards WHERE id = ? AND project_id = ?', id, projectId) ||
    !!get('SELECT 1 AS x FROM idea_frames WHERE id = ? AND project_id = ?', id, projectId) ||
    isEntry(projectId, id) ||
    isTask(projectId, id)
  );
}

export function createArrow(projectId: string, from: unknown, to: unknown): Row | { error: string } {
  const a = String(from ?? '');
  const b = String(to ?? '');
  if (!a || !b || a === b) return { error: 'An arrow joins two different items.' };
  if (!canvasItem(projectId, a) || !canvasItem(projectId, b)) return { error: 'Both ends must be on this canvas.' };
  const same = get('SELECT * FROM idea_arrows WHERE project_id = ? AND from_id = ? AND to_id = ?', projectId, a, b);
  if (same) return same;
  if (Number(get('SELECT COUNT(*) AS n FROM idea_arrows WHERE project_id = ?', projectId)?.n ?? 0) >= LIMITS.arrows) return { error: `A canvas holds at most ${LIMITS.arrows} arrows.` };
  const id = newId('ia');
  run('INSERT INTO idea_arrows (id, project_id, from_id, to_id, created_at) VALUES (?,?,?,?,?)', id, projectId, a, b, now());
  return get('SELECT * FROM idea_arrows WHERE id = ?', id)!;
}

export const getArrow = (id: string) => get('SELECT * FROM idea_arrows WHERE id = ?', id);
export const deleteArrow = (id: string) => run('DELETE FROM idea_arrows WHERE id = ?', id);

/** What a tile says it is doing now. Running: its worklist's current item or its status; then the other states. */
function nowLine(t: Row, waiting: boolean): { now: string; tone: 'run' | 'you' | 'idle' | 'done' } {
  if (t.state === 'done') return { now: '', tone: 'done' };
  if (waiting) return { now: 'waiting on you', tone: 'you' };
  if (t.state === 'active') {
    const item = t.driver_agent_id
      ? get("SELECT text FROM checklist WHERE agent_id = ? AND (task_id = ? OR task_id IS NULL) AND state = 'doing' ORDER BY sort LIMIT 1", t.driver_agent_id, t.id)?.text
      : undefined;
    const line = item || String(t.status_summary ?? '').split('\n')[0].trim();
    return { now: (line || 'working').slice(0, 140), tone: 'run' };
  }
  return { now: t.state === 'waiting' ? 'queued' : t.state, tone: 'idle' };
}

/** A preview small enough to send for every tile: an image, a compare or guide (their JSON), a chart, else none. */
function thumbOf(p: Row | undefined): Row | null {
  if (!p || !['image', 'compare', 'guide', 'chart'].includes(p.kind)) return null;
  return { id: p.id, project_id: p.project_id, kind: p.kind, title: p.title, caption: '', file: p.file, content: p.content, task_id: p.task_id, created_at: p.created_at };
}

/** The map as the web draws it: regions, entries, tiles with their live state, arrows and the links frames made. */
export function mapView(projectId: string, at = now()) {
  const since = getSince(projectId);
  const cutoff = at - SINCE[since];
  const tree = sectionTree(projectId);
  const docs = all(
    "SELECT id, title, summary, kind, status, importance, importance_rank, section_id FROM docs WHERE project_id = ? AND kind IN ('entry','goal','design') AND status NOT IN ('dropped','archived')",
    projectId,
  );
  const docIds = new Set(docs.map((d) => d.id as string));
  const regions: LayoutInput['regions'] = [];
  for (const { s } of walkTree(tree)) {
    const own = docs.filter((d) => d.section_id === s.id).sort(byReading);
    if (own.length) regions.push({ id: s.id, title: pathText(tree, s.id), entries: own.map((d) => d.id) });
  }
  const loose = docs.filter((d) => !d.section_id || !tree.byId.has(d.section_id)).sort(byReading);
  if (loose.length) regions.push({ id: NO_SECTION, title: 'No section', entries: loose.map((d) => d.id) });

  // Tasks: open ones in queue order, then done ones newest first; done ones older than the filter are left out.
  const rows = all(
    "SELECT id, title, state, description, done_when_ticks, driver_agent_id, status_summary, needs_from_user, doc_id, importance, position, created_at, finished_at, updated_at FROM tasks WHERE project_id = ? AND kind = 'task' AND state != 'dropped' AND merged_into IS NULL ORDER BY importance DESC, position, created_at",
    projectId,
  );
  const doneAt = (t: Row) => Number(t.finished_at ?? t.updated_at);
  const tasks = [...rows.filter((t) => t.state !== 'done'), ...rows.filter((t) => t.state === 'done' && doneAt(t) >= cutoff).sort((a, b) => doneAt(b) - doneAt(a))];
  const links = new Map<string, string[]>();
  for (const l of all("SELECT l.task_id, l.doc_id FROM doc_links l JOIN tasks t ON t.id = l.task_id WHERE t.project_id = ? AND l.relation = 'implements' ORDER BY l.id", projectId)) {
    links.set(l.task_id, [...(links.get(l.task_id) ?? []), l.doc_id]);
  }
  const tileIds = new Map<string, string[]>();
  const unlinked: string[] = [];
  for (const t of tasks) {
    const home = t.doc_id && docIds.has(t.doc_id) ? t.doc_id : (links.get(t.id) ?? []).find((d) => docIds.has(d));
    if (home) tileIds.set(home, [...(tileIds.get(home) ?? []), t.id]);
    else unlinked.push(t.id);
  }
  if (unlinked.length) {
    regions.push({ id: UNLINKED, title: 'Unlinked', entries: [UNLINKED] });
    tileIds.set(UNLINKED, unlinked);
  }
  const layout = layoutMap({ regions, tiles: tileIds, cardless: new Set([UNLINKED]) }, pinsOf(projectId));

  const waiting = new Map(all("SELECT task_id, COUNT(*) AS n FROM inbox WHERE project_id = ? AND status = 'open' AND task_id IS NOT NULL GROUP BY task_id", projectId).map((r) => [r.task_id as string, Number(r.n)]));
  const thumbs = new Map<string, Row>();
  for (const p of all(
    "SELECT id, project_id, task_id, kind, title, file, CASE WHEN kind IN ('chart','compare','guide') THEN content END AS content, created_at FROM previews WHERE project_id = ? AND task_id IS NOT NULL ORDER BY created_at DESC",
    projectId,
  )) {
    if (!thumbs.has(p.task_id)) thumbs.set(p.task_id, p);
  }
  const docById = new Map(docs.map((d) => [d.id as string, d]));
  const tiles = tasks.map((t) => {
    const box = layout.tiles.get(t.id)!;
    const items = doneWhenItems(t.description);
    const ticks = doneWhenTicks(t).filter((n) => n >= 1 && n <= items.length);
    const done = t.state === 'done';
    const line = nowLine(t, !done && ((waiting.get(t.id) ?? 0) > 0));
    return {
      id: t.id as string,
      title: t.title as string,
      state: t.state as string,
      ...box,
      now: line.now,
      tone: line.tone,
      done_at: done ? doneAt(t) : null,
      recent: done && at - doneAt(t) < RECENT_MS,
      done_when: { total: items.length, ticked: done ? items.length : ticks.length },
      thumb: thumbOf(thumbs.get(t.id)),
    };
  });
  const entries = [...layout.entries].map(([id, b]) => {
    const d = docById.get(id)!;
    return { id, title: d.title as string, summary: d.summary as string, status: d.status as string, ...b };
  });

  // A frame that became a discussion links to the task it became, or the tasks made from it, when they are on the map.
  const onMap = new Set(tiles.map((t) => t.id));
  const frameLinks: { from: string; to: string }[] = [];
  for (const f of all('SELECT id, discussion_id FROM idea_frames WHERE project_id = ? AND discussion_id IS NOT NULL', projectId)) {
    const targets = [f.discussion_id, ...all('SELECT task_id FROM discussion_tasks WHERE discussion_id = ?', f.discussion_id).map((r) => r.task_id)];
    for (const t of targets) if (onMap.has(t)) frameLinks.push({ from: f.id, to: t });
  }
  const arrows = all('SELECT id, from_id, to_id FROM idea_arrows WHERE project_id = ? ORDER BY created_at', projectId).map((a) => ({ id: a.id as string, from: a.from_id as string, to: a.to_id as string }));
  return { since, regions: layout.regions, entries, tiles, arrows, links: frameLinks };
}
