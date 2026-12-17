import { SCRATCH } from '../testenv.ts';
// Search relevance by meaning: a copy of a Helm database (read-only source), its rows embedded (timed, with the vectors'
// size on disk), then the cases in server/searchbench.json ("relevance.cases": a query and the item it should find)
// ranked by find twice: words only, and words blended with meaning (rankedsearch.ts). A case's rank is its target's
// place in find's list (1 = first; 0 = not in the first 15).
//   node server/checks/searchrelevance.check.ts <helm.db> [--save=<copy.db>] [--write]
// --save keeps the embedded copy (a later run on it skips embedding); --write stores the result in searchbench.json.
// Fails (exit 1) when a case ranks worse blended than by words alone, or a paraphrase case is not in the first 5.
import { DatabaseSync, backup } from 'node:sqlite';
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const [src] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const write = process.argv.includes('--write');
const save = process.argv.find((a) => a.startsWith('--save='))?.slice(7);
if (!src) {
  console.error('usage: searchrelevance.check.ts <helm.db> [--save=<copy.db>] [--write]');
  process.exit(2);
}
process.env.HELM_EMBED_MODEL_DIR = join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'helm-embed-model');
const from = new DatabaseSync(src, { readOnly: true });
await backup(from, `${SCRATCH}/helm.db`);
from.close();

const { db, get } = await import('../db.ts');
const { buildSearchIndexNow, searchIndexReady } = await import('../searchindex.ts');
const { buildVectorsNow, embedOne, stopEmbedding, enableEmbedding } = await import('../embed.ts');
const { findInProject } = await import('../search.ts');

if (!searchIndexReady()) buildSearchIndexNow();
enableEmbedding();
const rows = Number(get('SELECT COUNT(*) AS n FROM search_rows')?.n ?? 0);
const t0 = performance.now();
const embedded = await buildVectorsNow();
const embedS = Math.round((performance.now() - t0) / 100) / 10;
let vecBytes = 0;
try {
  vecBytes = Number(get("SELECT SUM(pgsize) AS b FROM dbstat WHERE name = 'search_vec'")?.b ?? 0);
} catch {}
console.log(`${rows} rows; embedded ${embedded} in ${embedS} s; vectors ${Math.round(vecBytes / 1e5) / 10} MB`);
if (save) db.exec(`VACUUM INTO '${save.replace(/'/g, "''")}'`);

type Case = { q: string; want: string; also?: string[]; kind: 'paraphrase' | 'words' };
const benchFile = fileURLToPath(new URL('../searchbench.json', import.meta.url));
const bench = JSON.parse(readFileSync(benchFile, 'utf8'));
const cases: Case[] = bench.relevance?.cases ?? [];
const projectOf = (id: string) => String(get('SELECT project_id AS p FROM tasks WHERE id = ? UNION ALL SELECT project_id FROM docs WHERE id = ?', id, id)?.p ?? '');
/** The place of the first of the case's items in the list (its target, or another it accepts: `also`). */
const rank = (hits: { id: string }[], c: Case) => hits.findIndex((h) => h.id === c.want || !!c.also?.includes(h.id)) + 1;

const results: { q: string; kind: string; words: number; blended: number; ms: number }[] = [];
let fail = 0;
for (const c of cases) {
  const pid = projectOf(c.want);
  if (!pid) {
    console.log(`skip  ${c.want} not in this database`);
    continue;
  }
  const words = rank(findInProject(pid, c.q, undefined, 15), c);
  const s = performance.now();
  const q = await embedOne(c.q);
  const blended = rank(findInProject(pid, c.q, undefined, 15, undefined, q), c);
  const ms = Math.round((performance.now() - s) * 10) / 10;
  const worse = (words > 0 && (blended === 0 || blended > words)) || (c.kind === 'paraphrase' && (blended === 0 || blended > 5));
  if (worse) fail++;
  results.push({ q: c.q, kind: c.kind, words, blended, ms });
  console.log(`${worse ? 'FAIL' : 'ok  '} ${c.kind.padEnd(10)} words ${String(words || '-').padStart(2)}  blended ${String(blended || '-').padStart(2)}  ${ms} ms  "${c.q}"`);
}
stopEmbedding();
const found = (k: 'words' | 'blended', kind: string) => results.filter((r) => r.kind === kind && r[k] > 0 && r[k] <= 5).length;
const summary = {
  measured_at: new Date().toISOString().slice(0, 10),
  model: 'all-MiniLM-L6-v2 (int8 ONNX, onnxruntime-web WASM, 4 threads)',
  rows,
  embed_s: embedded ? embedS : bench.relevance?.embed_s,
  vectors_mb: Math.round(vecBytes / 1e5) / 10,
  paraphrase_top5: { words: found('words', 'paraphrase'), blended: found('blended', 'paraphrase'), of: results.filter((r) => r.kind === 'paraphrase').length },
  words_top5: { words: found('words', 'words'), blended: found('blended', 'words'), of: results.filter((r) => r.kind === 'words').length },
};
console.log(JSON.stringify(summary));
if (write) {
  bench.relevance = { ...summary, cases, results };
  writeFileSync(benchFile, `${JSON.stringify(bench, null, 1)}\n`);
}
console.log(fail ? `FAIL ${fail} case(s) worse or not found` : 'ok   no case worse; every paraphrase in the first 5');
process.exit(fail ? 1 : 0);
