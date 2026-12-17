import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

// Semantic search's vectors: a small sentence-embedding model run locally, and one vector per row of the ranked search's
// index (searchschema.ts search_rows), so find, search_helm, related past work, the queue review's duplicate pairs and
// the chat's closest discussions can match by meaning as well as by words.
//
// Model: all-MiniLM-L6-v2 (sentence-transformers; ONNX export, int8-quantized, 23 MB; 384 dimensions, mean pooled,
// normalized), run by onnxruntime-web's WebAssembly build: no native library, so the Nix package needs nothing beyond
// the npm lockfile. Picked over bge-small-en-v1.5 on short English text: twice as fast and its scores spread wider
// (an unrelated pair near 0.1, a paraphrase 0.4 to 0.8), which makes thresholds easier to hold. Its files come from a
// pinned revision checked by sha256: packaged next to the code by nix/package.nix (models/), else downloaded once
// into HELM_DATA/models. Nothing leaves the machine when embedding.
//
// Process: inference runs in a worker thread (this same file, started with workerData.helmEmbed), so a batch never
// stops the runner's event loop; the worker exits after IDLE_MS unused. Only the runner embeds (enableEmbedding):
// the web service reads stored vectors and never loads the model.
//
// Storage: search_vec (rid = search_rows.id, vec = 384 int8, the unit vector times 127). A row of search_rows that
// is deleted or updated (an item's text changed: the triggers re-create or upsert its row) loses its vector by trigger;
// the builder (startEmbedIndex) embeds rows without one, newest first, in small batches, so new writes get theirs
// within seconds and an interrupted build resumes by itself. A lease in search_meta keeps it to one process.

export const MODEL = {
  name: 'all-MiniLM-L6-v2',
  repo: 'Xenova/all-MiniLM-L6-v2',
  revision: '751bff37182d3f1213fa05d7196b954e230abad9',
  files: {
    'model_quantized.onnx': { path: 'onnx/model_quantized.onnx', sha256: 'afdb6f1a0e45b715d0bb9b11772f032c399babd23bfc31fed1c170afc848bdb1' },
    'tokenizer.json': { path: 'tokenizer.json', sha256: 'da0e79933b9ed51798a3ae27893d3c5fa4a201126cef75586296df9b4d2c62a0' },
  } as Record<string, { path: string; sha256: string }>,
};
export const DIM = 384;
/** Word pieces per text: the model was trained on 128; longer texts are cut (their start says what they are about). */
export const MAX_TOKENS = 128;
const BATCH = 32;
const IDLE_MS = 5 * 60_000;
const THREADS = 4;

// ---------- the tokenizer (BERT uncased WordPiece, as the model's tokenizer.json says) ----------

export type Vocab = Map<string, number>;

const PUNCT = /[\p{P}\p{S}]/u;
const CJK = /([㐀-䶿一-鿿豈-﫿\u{20000}-\u{2fa1f}])/gu;

function wordPieces(word: string, vocab: Vocab, out: number[]) {
  const unk = vocab.get('[UNK]')!;
  if (word.length > 100) return void out.push(unk);
  const pieces: number[] = [];
  let start = 0;
  while (start < word.length) {
    let end = word.length;
    let id: number | undefined;
    while (start < end) {
      id = vocab.get((start > 0 ? '##' : '') + word.slice(start, end));
      if (id !== undefined) break;
      end--;
    }
    if (id === undefined) return void out.push(unk);
    pieces.push(id);
    start = end;
  }
  out.push(...pieces);
}

/** The model's input ids for a text: [CLS] pieces… [SEP], at most `max` in all. */
export function tokenize(text: string, vocab: Vocab, max = MAX_TOKENS): number[] {
  const clean = text
    .replace(/[\u0000�]|[\p{Cc}]/gu, (c) => (/\s/.test(c) ? c : ' '))
    .normalize('NFD')
    .replace(/\p{Mn}/gu, '')
    .toLowerCase()
    .replace(CJK, ' $1 ');
  const ids = [vocab.get('[CLS]')!];
  for (const w of clean.split(/\s+/)) {
    if (!w) continue;
    let buf = '';
    for (const c of w) {
      if (PUNCT.test(c)) {
        if (buf) wordPieces(buf, vocab, ids);
        buf = '';
        wordPieces(c, vocab, ids);
      } else buf += c;
    }
    if (buf) wordPieces(buf, vocab, ids);
    if (ids.length >= max) break;
  }
  ids.length = Math.min(ids.length, max - 1);
  ids.push(vocab.get('[SEP]')!);
  return ids;
}

export function loadVocab(dir: string): Vocab {
  const tok = JSON.parse(readFileSync(join(dir, 'tokenizer.json'), 'utf8'));
  return new Map(Object.entries(tok.model.vocab as Record<string, number>));
}

// ---------- the model's files ----------

/**
 * Where the model's files are: HELM_EMBED_MODEL_DIR (tests, measurements), the copy packaged with the code (Nix), else
 * HELM_DATA/models/<name>, downloaded there on first use.
 */
export async function modelDir(): Promise<string> {
  const { APP_ROOT, DATA_DIR } = await import('./config.ts');
  const explicit = (process.env.HELM_EMBED_MODEL_DIR ?? '').trim();
  const packaged = join(APP_ROOT, 'models', MODEL.name);
  const dir = explicit || (haveFiles(packaged) ? packaged : join(DATA_DIR, 'models', MODEL.name));
  if (!haveFiles(dir)) await download(dir);
  return dir;
}

const haveFiles = (dir: string) => Object.keys(MODEL.files).every((f) => existsSync(join(dir, f)));

async function download(dir: string) {
  mkdirSync(dir, { recursive: true });
  for (const [name, f] of Object.entries(MODEL.files)) {
    const to = join(dir, name);
    if (existsSync(to)) continue;
    const url = `https://huggingface.co/${MODEL.repo}/resolve/${MODEL.revision}/${f.path}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Downloading ${url}: HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    const sum = createHash('sha256').update(buf).digest('hex');
    if (sum !== f.sha256) throw new Error(`Downloaded ${name} has sha256 ${sum}, expected ${f.sha256}`);
    writeFileSync(`${to}.part`, buf);
    renameSync(`${to}.part`, to);
  }
}

// ---------- the worker ----------

type Job = { id: number; texts: string[] };
type Done = { id: number; vecs?: Float32Array[]; error?: string };

if (!isMainThread && workerData?.helmEmbed) {
  const ort = await import('onnxruntime-web');
  const dir = String(workerData.dir);
  ort.env.wasm.numThreads = Number(workerData.threads) || 1;
  const vocab = loadVocab(dir);
  const session = await ort.InferenceSession.create(readFileSync(join(dir, 'model_quantized.onnx')), { executionProviders: ['wasm'] });
  const run = async (texts: string[]): Promise<Float32Array[]> => {
    const enc = texts.map((t) => tokenize(t, vocab));
    const B = enc.length;
    const L = Math.max(...enc.map((e) => e.length));
    const ids = new BigInt64Array(B * L);
    const mask = new BigInt64Array(B * L);
    enc.forEach((e, i) => e.forEach((id, j) => { ids[i * L + j] = BigInt(id); mask[i * L + j] = 1n; }));
    const out = await session.run({
      input_ids: new ort.Tensor('int64', ids, [B, L]),
      attention_mask: new ort.Tensor('int64', mask, [B, L]),
      token_type_ids: new ort.Tensor('int64', new BigInt64Array(B * L), [B, L]),
    });
    const h = out.last_hidden_state;
    const d = h.data as Float32Array;
    const H = h.dims[2];
    return enc.map((e, i) => {
      // Mean of the token vectors (the model's pooling), then unit length.
      const v = new Float32Array(H);
      for (let j = 0; j < e.length; j++) for (let k = 0; k < H; k++) v[k] += d[(i * L + j) * H + k];
      let n = 0;
      for (let k = 0; k < H; k++) n += v[k] * v[k];
      n = Math.sqrt(n) || 1;
      for (let k = 0; k < H; k++) v[k] /= n;
      return v;
    });
  };
  parentPort!.on('message', async (job: Job) => {
    try {
      // Texts of like length together: padding costs as much as text.
      parentPort!.postMessage({ id: job.id, vecs: await run(job.texts) } satisfies Done);
    } catch (err) {
      parentPort!.postMessage({ id: job.id, error: String((err as Error)?.message ?? err) } satisfies Done);
    }
  });
  parentPort!.postMessage({ id: 0 } satisfies Done);
}

// ---------- embedding, from the main thread ----------

let enabled = false;
/** The runner (or the one process) embeds; anything else only reads stored vectors. */
export function enableEmbedding(on = true) {
  enabled = on;
}
export const embeddingEnabled = () => enabled;

let worker: Worker | null = null;
let ready: Promise<void> | null = null;
let seq = 0;
let idle: NodeJS.Timeout | null = null;
const pending = new Map<number, { resolve: (v: Float32Array[]) => void; reject: (e: Error) => void }>();
let failedAt = 0;

function stopWorker() {
  if (idle) clearTimeout(idle);
  idle = null;
  const w = worker;
  worker = null;
  ready = null;
  for (const p of pending.values()) p.reject(new Error('embedding worker stopped'));
  pending.clear();
  void w?.terminate();
}

function startWorker(): Promise<void> {
  if (ready) return ready;
  ready = (async () => {
    const dir = await modelDir();
    const w = new Worker(new URL(import.meta.url), { workerData: { helmEmbed: true, dir, threads: THREADS } });
    worker = w;
    w.unref();
    await new Promise<void>((resolve, reject) => {
      w.on('message', (m: Done) => {
        if (m.id === 0) return resolve();
        const p = pending.get(m.id);
        pending.delete(m.id);
        if (!p) return;
        if (m.vecs) p.resolve(m.vecs);
        else p.reject(new Error(m.error ?? 'embedding failed'));
      });
      w.on('error', (err) => {
        reject(err);
        if (worker === w) stopWorker();
      });
      w.on('exit', () => {
        reject(new Error('embedding worker exited'));
        if (worker === w) stopWorker();
      });
    });
  })();
  ready.catch(() => {
    failedAt = Date.now();
    stopWorker();
  });
  return ready;
}

/**
 * Unit vectors for `texts` (in order), or null where embedding is off in this process or the model cannot load (it
 * tries again after a minute). Never throws.
 */
export async function embedTexts(texts: string[]): Promise<Float32Array[] | null> {
  if (!enabled || !texts.length) return texts.length ? null : [];
  if (Date.now() - failedAt < 60_000) return null;
  try {
    await startWorker();
    const out: Float32Array[] = [];
    for (let i = 0; i < texts.length; i += BATCH) {
      const id = ++seq;
      const part = await new Promise<Float32Array[]>((resolve, reject) => {
        pending.set(id, { resolve, reject });
        worker!.postMessage({ id, texts: texts.slice(i, i + BATCH) } satisfies Job);
      });
      out.push(...part);
    }
    if (idle) clearTimeout(idle);
    idle = setTimeout(stopWorker, IDLE_MS);
    idle.unref?.();
    return out;
  } catch (err) {
    console.error('Embedding failed:', (err as Error)?.message ?? err);
    failedAt = Date.now();
    return null;
  }
}

/** One text's vector (a query, a chat message, a proposed task), or null. */
export async function embedOne(text: string): Promise<Float32Array | null> {
  return (await embedTexts([text.slice(0, 2000)]))?.[0] ?? null;
}

export function stopEmbedding() {
  stopWorker();
}

// ---------- vectors in the database ----------

/** A unit vector as stored: int8, times 127. */
export function pack(v: Float32Array): Uint8Array {
  const out = new Int8Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = Math.max(-127, Math.min(127, Math.round(v[i] * 127)));
  return new Uint8Array(out.buffer);
}
export function unpack(b: Uint8Array): Float32Array {
  const i8 = new Int8Array(b.buffer, b.byteOffset, b.byteLength);
  const v = new Float32Array(i8.length);
  let n = 0;
  for (let i = 0; i < i8.length; i++) n += i8[i] * i8[i];
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < i8.length; i++) v[i] = i8[i] / n;
  return v;
}

export const cosine = (a: Float32Array, b: Float32Array) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
};

/** The text a row is embedded from: its title, own text and extras, as the full-text index holds them. */
export const rowText = (r: { title?: unknown; body?: unknown; more?: unknown }) =>
  [r.title, r.body, r.more].map((s) => String(s ?? '').trim()).filter(Boolean).join('\n').slice(0, 2000);

const db = async () => import('./db.ts');

/** Rows of search_rows still without a vector. */
export async function vecBacklog(): Promise<number> {
  const { get } = await db();
  return Number(get('SELECT COUNT(*) AS n FROM search_rows r WHERE NOT EXISTS (SELECT 1 FROM search_vec v WHERE v.rid = r.id)')?.n ?? 0);
}

/**
 * Embed the next batch of rows without a vector, newest first. Returns how many were embedded (0: none left, or
 * embedding is unavailable).
 */
export async function vecStep(batch = BATCH * 2): Promise<number> {
  const { all, run, tx } = await db();
  const rows = all(
    `SELECT r.id AS rid, f.title, f.body, f.more FROM search_rows r JOIN search_fts f ON f.rowid = r.id
     WHERE NOT EXISTS (SELECT 1 FROM search_vec v WHERE v.rid = r.id) ORDER BY r.id DESC LIMIT ${batch}`,
  );
  if (!rows.length) return 0;
  // Like lengths together, so a batch pads little.
  const texts = rows.map((r) => rowText(r));
  const order = texts.map((t, i) => i).sort((a, b) => texts[a].length - texts[b].length);
  const vecs = await embedTexts(order.map((i) => texts[i]));
  if (!vecs) return 0;
  tx(() => {
    order.forEach((i, k) => {
      // A row deleted while it was embedded is left out (the trigger would not see it again).
      run('INSERT OR REPLACE INTO search_vec (rid, vec) SELECT ?, ? WHERE EXISTS (SELECT 1 FROM search_rows WHERE id = ?)', rows[i].rid, pack(vecs[k]), rows[i].rid);
    });
  });
  return rows.length;
}

const LEASE_MS = 60_000;
const me = `${hostname()}:${process.pid}`;
let timer: NodeJS.Timeout | null = null;
let poke: (() => void) | null = null;

async function lease(): Promise<boolean> {
  const { get, run, tx, now } = await db();
  return tx(() => {
    const held = get("SELECT value FROM search_meta WHERE key = 'vec_lease'")?.value as string | undefined;
    if (held) {
      const [who, until] = held.split('@');
      if (who !== me && Number(until) > now()) return false;
    }
    run("INSERT OR REPLACE INTO search_meta (key, value) VALUES ('vec_lease', ?)", `${me}@${now() + LEASE_MS}`);
    return true;
  });
}

/** Keep every indexed row embedded: the backlog in batches, then new rows every few seconds. The runner only. */
export function startEmbedIndex(onError: (err: unknown) => void = (err) => console.error('Embedding index:', err)) {
  if (timer) return;
  enableEmbedding();
  let started = 0;
  let done = 0;
  const schedule = (ms: number) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(tick, ms);
    timer.unref?.();
  };
  const tick = async () => {
    timer = null;
    let n = 0;
    try {
      if (await lease()) {
        if (!started) started = Date.now();
        n = await vecStep();
        done += n;
        if (!n && done > 500) console.log(`Embedding index: ${done} rows in ${Date.now() - started} ms.`);
        if (!n) [started, done] = [0, 0];
      }
    } catch (err) {
      onError(err);
    }
    if (poke) schedule(n ? 0 : 10_000);
  };
  poke = () => schedule(0);
  schedule(0);
}

export function stopEmbedIndex() {
  if (timer) clearTimeout(timer);
  timer = null;
  poke = null;
  stopWorker();
}

/** Tests and measurements: embed every row now. */
export async function buildVectorsNow(): Promise<number> {
  enableEmbedding();
  let total = 0;
  for (let n; (n = await vecStep(256)); ) total += n;
  return total;
}
