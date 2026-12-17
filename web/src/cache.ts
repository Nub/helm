/**
 * The device's copy of the live data (api.ts useLive): the last answer to each GET path, kept in IndexedDB so a page
 * opened again, even after the app was closed, shows at once and is then revalidated with its ETag (the server answers
 * 304 with no body when nothing changed). Keyed by request path (which names the project). Bounded: past MAX_BYTES the
 * least recently used answers go. Dropped whole when the format changes (FORMAT: this build of the app, so an update
 * never shows an older build's shapes) and on sign-out (the server says the device is not signed in).
 *
 * The store is an interface so tests can run it without a browser (memoryBackend).
 */

/** What one cached answer holds: the JSON text as the server sent it, its ETag, and when the server last confirmed it. */
export type Cached = { key: string; text: string; etag: string; at: number };
type Meta = { key: string; size: number; used: number };

export interface Backend {
  get(key: string): Promise<Cached | undefined>;
  put(rec: Cached, meta: Meta): Promise<void>;
  remove(keys: string[]): Promise<void>;
  metas(): Promise<Meta[]>;
  touch(meta: Meta): Promise<void>;
  clear(): Promise<void>;
}

/** Total JSON text kept on the device, and the largest single answer worth keeping. */
export const MAX_BYTES = 40 * 1024 * 1024;
const MAX_ONE = 8 * 1024 * 1024;
/** An answer refetched often (the project state while agents work) is written at most this often. */
const WRITE_MS = 5000;

// The bundle's own URL carries its content hash: a new build reads none of an older build's answers.
export const FORMAT = `1 ${import.meta.url}`;
const FORMAT_KEY = 'helm-cache-format';
const SIGNED_IN_KEY = 'helm-signed-in';

let backend: Backend | null = null;
let ready: Promise<Backend | null> | null = null;
let index = new Map<string, Meta>();
let total = 0;
const pending = new Map<string, { rec: Cached; timer: ReturnType<typeof setTimeout> | null }>();
/** A use stamp that always grows, so two uses in one millisecond still order. */
let last = 0;
const stamp = () => (last = Math.max(Date.now(), last + 1));

const ls = (): Storage | null => {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
};

/** Use this store (tests), or the browser's IndexedDB by default. */
export function useBackend(b: Backend | null) {
  backend = b;
  ready = null;
  index = new Map();
  total = 0;
  pending.clear();
}

function open(): Promise<Backend | null> {
  if (ready) return ready;
  ready = (async () => {
    const b = backend ?? (await idbBackend().catch(() => null));
    if (!b) return null;
    backend = b;
    const s = ls();
    if (s && s.getItem(FORMAT_KEY) !== FORMAT) {
      await b.clear().catch(() => {});
      s.setItem(FORMAT_KEY, FORMAT);
    }
    for (const m of await b.metas().catch(() => [] as Meta[])) {
      index.set(m.key, m);
      total += m.size;
    }
    return b;
  })();
  return ready;
}

/** Open the store early (app start), so the first page's read does not wait on it. */
export function warmCache() {
  void open();
}

/** The cached answer for a path, if any. */
export async function readCached(key: string): Promise<Cached | undefined> {
  const p = pending.get(key);
  if (p) return p.rec;
  const b = await open();
  if (!b) return undefined;
  const rec = await b.get(key).catch(() => undefined);
  if (rec) {
    const m = index.get(key);
    if (m) {
      m.used = stamp();
      void b.touch(m).catch(() => {});
    }
  }
  return rec;
}

/** Keep a fresh answer (written after a short pause, so a burst of refetches is one write). */
export function writeCached(rec: Cached) {
  if (rec.text.length > MAX_ONE) return;
  const p = pending.get(rec.key);
  if (p) {
    p.rec = rec;
    return;
  }
  const entry = { rec, timer: null as ReturnType<typeof setTimeout> | null };
  pending.set(rec.key, entry);
  entry.timer = setTimeout(() => void flushOne(rec.key), WRITE_MS);
}

/** The server confirmed a cached answer is current (304): only its time changes. */
export function confirmCached(key: string, at: number) {
  const p = pending.get(key);
  if (p) {
    p.rec = { ...p.rec, at };
    return;
  }
  void readCached(key).then((rec) => rec && writeCached({ ...rec, at }));
}

async function flushOne(key: string) {
  const p = pending.get(key);
  if (!p) return;
  pending.delete(key);
  if (p.timer) clearTimeout(p.timer);
  const b = await open();
  if (!b) return;
  const size = p.rec.text.length;
  const old = index.get(key);
  if (old) total -= old.size;
  const meta = { key, size, used: stamp() };
  index.set(key, meta);
  total += size;
  await b.put(p.rec, meta).catch(() => {});
  if (total > MAX_BYTES) {
    const drop: string[] = [];
    for (const m of [...index.values()].sort((x, y) => x.used - y.used)) {
      if (total <= MAX_BYTES * 0.8) break;
      if (m.key === key) continue;
      drop.push(m.key);
      index.delete(m.key);
      total -= m.size;
    }
    await b.remove(drop).catch(() => {});
  }
}

/** Write everything waiting now (the page is being hidden or closed). */
export async function flushCache() {
  await Promise.all([...pending.keys()].map(flushOne));
}

/** Forget everything on this device (signed out). */
export async function clearCache() {
  for (const p of pending.values()) if (p.timer) clearTimeout(p.timer);
  pending.clear();
  index.clear();
  total = 0;
  ls()?.removeItem(SIGNED_IN_KEY);
  const b = await open();
  await b?.clear().catch(() => {});
}

/** Bytes the cache holds now (tests and the check). */
export const cacheBytes = () => total;

/** Whether this device was signed in last time, so the app can show its cached pages before the session check answers. */
export const wasSignedIn = () => ls()?.getItem(SIGNED_IN_KEY) === '1';
export const markSignedIn = () => ls()?.setItem(SIGNED_IN_KEY, '1');

// ---------- backends ----------

const req = <T>(r: IDBRequest<T>) => new Promise<T>((ok, fail) => ((r.onsuccess = () => ok(r.result)), (r.onerror = () => fail(r.error))));
const done = (t: IDBTransaction) => new Promise<void>((ok, fail) => ((t.oncomplete = () => ok()), (t.onerror = t.onabort = () => fail(t.error))));

async function idbBackend(): Promise<Backend | null> {
  if (typeof indexedDB === 'undefined') return null;
  const o = indexedDB.open('helm-cache', 1);
  o.onupgradeneeded = () => {
    o.result.createObjectStore('data', { keyPath: 'key' });
    o.result.createObjectStore('meta', { keyPath: 'key' });
  };
  const db = await req(o);
  return {
    get: (key) => req(db.transaction('data').objectStore('data').get(key)),
    async put(rec, meta) {
      const t = db.transaction(['data', 'meta'], 'readwrite');
      t.objectStore('data').put(rec);
      t.objectStore('meta').put(meta);
      await done(t);
    },
    async remove(keys) {
      if (!keys.length) return;
      const t = db.transaction(['data', 'meta'], 'readwrite');
      for (const k of keys) {
        t.objectStore('data').delete(k);
        t.objectStore('meta').delete(k);
      }
      await done(t);
    },
    metas: () => req(db.transaction('meta').objectStore('meta').getAll()),
    async touch(meta) {
      const t = db.transaction('meta', 'readwrite');
      t.objectStore('meta').put(meta);
      await done(t);
    },
    async clear() {
      const t = db.transaction(['data', 'meta'], 'readwrite');
      t.objectStore('data').clear();
      t.objectStore('meta').clear();
      await done(t);
    },
  };
}

/** An in-memory store with the same behaviour (tests). */
export function memoryBackend(): Backend & { data: Map<string, Cached> } {
  const data = new Map<string, Cached>();
  const meta = new Map<string, Meta>();
  return {
    data,
    get: async (k) => data.get(k),
    put: async (r, m) => void (data.set(r.key, r), meta.set(m.key, m)),
    remove: async (ks) => ks.forEach((k) => (data.delete(k), meta.delete(k))),
    metas: async () => [...meta.values()],
    touch: async (m) => void meta.set(m.key, m),
    clear: async () => (data.clear(), meta.clear()),
  };
}
