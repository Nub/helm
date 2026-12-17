import { all, get } from './db.ts';
import { DIM, cosine, unpack } from './embed.ts';

// Reading the stored vectors (embed.ts): every vector of search_vec held in memory with its row's item, kind and
// project, refreshed when the table changes, and the nearest items to a vector found by a scan (44k rows of 384 int8:
// a few milliseconds). Works in either process: the web service reads vectors the runner wrote.

type Cache = { n: number; max: number; rids: Int32Array; vecs: Int8Array; keys: string[]; srcs: string[]; projects: string[] };
let cache: Cache | null = null;
let checkedAt = 0;

/** All vectors, reloaded when rows were added or removed since the last look (checked at most every 2 s). */
function load(): Cache {
  const t = Date.now();
  if (cache && t - checkedAt < 2000) return cache;
  checkedAt = t;
  const s = get('SELECT COUNT(*) AS n, MAX(rid) AS m FROM search_vec');
  const n = Number(s?.n ?? 0);
  const max = Number(s?.m ?? 0);
  if (cache && cache.n === n && cache.max === max) return cache;
  const rows = all('SELECT v.rid, v.vec, r.kind, r.item, r.src, r.project_id FROM search_vec v JOIN search_rows r ON r.id = v.rid');
  const c: Cache = { n, max, rids: new Int32Array(rows.length), vecs: new Int8Array(rows.length * DIM), keys: [], srcs: [], projects: [] };
  rows.forEach((r, i) => {
    c.rids[i] = Number(r.rid);
    const b = r.vec as Uint8Array;
    if (b.byteLength === DIM) c.vecs.set(new Int8Array(b.buffer, b.byteOffset, DIM), i * DIM);
    c.keys.push(`${r.kind}:${r.item}`);
    c.srcs.push(String(r.src));
    c.projects.push(String(r.project_id));
  });
  cache = c;
  return c;
}

/** Forget the cache (tests, after writing vectors directly). */
export function resetVecCache() {
  cache = null;
}

export const vectorCount = () => load().rids.length;

/** How much a row counts toward its item: an item's own text fully, a thread message or final report a little less. */
const OWN = new Set(['task', 'doc', 'preview', 'report', 'journal', 'knowledge', 'term', 'tool', 'dash', 'tile', 'agent', 'chat']);
const SUB_WEIGHT = 0.92;

export type Near = { key: string; kind: string; item: string; rid: number; sim: number; project_id: string };

/**
 * The items nearest `q`, best first: each item at its best row (thread messages and reports weighted SUB_WEIGHT), at
 * least `min`, at most `limit`. Filters: one project or a set of them, kinds of search_rows (task covers discussions),
 * own rows only.
 */
export function nearest(q: Float32Array, opts: { projects?: Set<string> | null; kinds?: string[]; limit: number; min?: number; ownOnly?: boolean }): Near[] {
  const c = load();
  const kinds = opts.kinds ? new Set(opts.kinds) : null;
  const min = opts.min ?? 0;
  const qi = new Float32Array(DIM);
  // Stored as int8 times 127: scale the query once instead of every row.
  for (let k = 0; k < DIM; k++) qi[k] = q[k] / 127;
  const best = new Map<string, Near>();
  for (let i = 0; i < c.rids.length; i++) {
    if (opts.projects && !opts.projects.has(c.projects[i])) continue;
    const key = c.keys[i];
    const colon = key.indexOf(':');
    const kind = key.slice(0, colon);
    if (kinds && !kinds.has(kind)) continue;
    const own = OWN.has(c.srcs[i]);
    if (opts.ownOnly && !own) continue;
    let s = 0;
    const o = i * DIM;
    for (let k = 0; k < DIM; k++) s += qi[k] * c.vecs[o + k];
    if (!own) s *= SUB_WEIGHT;
    if (s < min) continue;
    const had = best.get(key);
    if (!had || had.sim < s) best.set(key, { key, kind, item: key.slice(colon + 1), rid: c.rids[i], sim: s, project_id: c.projects[i] });
  }
  return [...best.values()].sort((a, b) => b.sim - a.sim).slice(0, opts.limit);
}

/** The vector of an item's own row (a task's title and description, a Spec entry's text…), or null if not embedded yet. */
export function itemVector(kind: string, item: string): Float32Array | null {
  const r = get(
    `SELECT v.vec FROM search_rows r JOIN search_vec v ON v.rid = r.id WHERE r.kind = ? AND r.item = ? AND r.src = ?`,
    kind, item, kind === 'dashboard' ? 'dash' : kind,
  );
  return r ? unpack(r.vec as Uint8Array) : null;
}

/** Own-row vectors of many items of one kind at once. */
export function itemVectors(kind: string, items: string[]): Map<string, Float32Array> {
  const out = new Map<string, Float32Array>();
  if (!items.length) return out;
  for (const r of all(
    `SELECT r.item, v.vec FROM search_rows r JOIN search_vec v ON v.rid = r.id WHERE r.kind = ? AND r.src = ? AND r.item IN (SELECT value FROM json_each(?))`,
    kind, kind, JSON.stringify(items),
  )) out.set(String(r.item), unpack(r.vec as Uint8Array));
  return out;
}

/**
 * Each item's centre: the mean of its own row's vector (counted twice) and its thread's (messages, discoveries), unit
 * length. A discussion started with only a title says what it is about in its first messages.
 */
export function itemCentres(kind: string, items: string[]): Map<string, Float32Array> {
  const out = new Map<string, Float32Array>();
  if (!items.length) return out;
  for (const r of all(
    `SELECT r.item, r.src, v.vec FROM search_rows r JOIN search_vec v ON v.rid = r.id WHERE r.kind = ? AND r.item IN (SELECT value FROM json_each(?))`,
    kind, JSON.stringify(items),
  )) {
    const key = String(r.item);
    const sum = out.get(key) ?? new Float32Array(DIM);
    const v = unpack(r.vec as Uint8Array);
    const w = r.src === kind ? 2 : 1;
    for (let k = 0; k < DIM; k++) sum[k] += w * v[k];
    out.set(key, sum);
  }
  for (const v of out.values()) {
    const n = Math.sqrt(cosine(v, v)) || 1;
    for (let k = 0; k < DIM; k++) v[k] /= n;
  }
  return out;
}

export { cosine };

// ---------- topics: items grouped by meaning ----------

export type Topic = { label: string; items: string[] };

/**
 * Items grouped by topic: average-link clustering of their centres (itemCentres), merged while the two closest groups are at
 * least `min` alike on average. Items without a vector, and groups of one, go last as "Other". Each group is labelled
 * by its most central item. O(n³) at worst: the caller passes at most a few hundred items.
 */
export function groupByTopic(kind: string, rows: { id: string; title: string }[], min = 0.42): Topic[] {
  const vecs = itemCentres(kind, rows.map((r) => r.id));
  const have = rows.filter((r) => vecs.has(r.id));
  const n = have.length;
  const sim = new Float32Array(n * n);
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) sim[i * n + j] = sim[j * n + i] = cosine(vecs.get(have[i].id)!, vecs.get(have[j].id)!);
  // Average link, kept up to date as groups merge (Lance-Williams): link[i][j] is the mean similarity of their members.
  const link = Float32Array.from(sim);
  const members: (number[] | null)[] = have.map((_, i) => [i]);
  for (;;) {
    let bi = -1;
    let bj = -1;
    let bs = min;
    for (let i = 0; i < n; i++) {
      if (!members[i]) continue;
      for (let j = i + 1; j < n; j++) if (members[j] && link[i * n + j] >= bs) [bi, bj, bs] = [i, j, link[i * n + j]];
    }
    if (bi < 0) break;
    const [a, b] = [members[bi]!.length, members[bj]!.length];
    for (let k = 0; k < n; k++) {
      if (!members[k] || k === bi || k === bj) continue;
      link[bi * n + k] = link[k * n + bi] = (a * link[bi * n + k] + b * link[bj * n + k]) / (a + b);
    }
    members[bi] = [...members[bi]!, ...members[bj]!];
    members[bj] = null;
  }
  const groups = members.filter((g): g is number[] => !!g);
  const out: Topic[] = [];
  const other: string[] = rows.filter((r) => !vecs.has(r.id)).map((r) => r.id);
  for (const g of groups.sort((a, b) => b.length - a.length)) {
    if (g.length < 2) {
      other.push(have[g[0]].id);
      continue;
    }
    // The item most like the rest names the group.
    let centre = g[0];
    let most = -Infinity;
    for (const i of g) {
      const s = g.reduce((acc, j) => acc + (i === j ? 0 : sim[i * n + j]), 0);
      if (s > most) [centre, most] = [i, s];
    }
    out.push({ label: have[centre].title, items: [centre, ...g.filter((i) => i !== centre)].map((i) => have[i].id) });
  }
  if (other.length) out.push({ label: 'Other', items: other });
  return out;
}
