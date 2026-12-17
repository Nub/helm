import { SCRATCH } from './testenv.ts';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { join } from 'node:path';

// The model's files are downloaded once into a cache outside the scratch data (23 MB), shared by test runs.
export const TEST_MODEL_DIR = join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'helm-embed-model');
process.env.HELM_EMBED_MODEL_DIR = TEST_MODEL_DIR;
void SCRATCH;

const { tokenize, embedTexts, enableEmbedding, stopEmbedding, cosine, pack, unpack, modelDir, loadVocab } = await import('./embed.ts');

after(() => stopEmbedding());

test('tokenizer: BERT uncased word pieces, accents and punctuation split, cut at the limit', async () => {
  const vocab = loadVocab(await modelDir());
  const ids = tokenize('Résumé: searching node:sqlite!', vocab);
  const words = ids.map((i) => [...vocab].find(([, v]) => v === i)![0]);
  assert.deepEqual(words, ['[CLS]', 'resume', ':', 'searching', 'node', ':', 'sql', '##ite', '!', '[SEP]']);
  assert.equal(tokenize('word '.repeat(500), vocab, 16).length, 16);
});

test('pack and unpack keep a unit vector close', () => {
  const v = new Float32Array(384).map((_, i) => Math.sin(i));
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  const u = v.map((x) => x / n);
  assert.ok(cosine(u, unpack(pack(u))) > 0.999);
});

test('embeddings: paraphrases are close, unrelated texts are not; off in a process that does not embed', async () => {
  assert.equal(await embedTexts(['x']), null);
  enableEmbedding();
  const [a, b, c] = (await embedTexts(['Kev keeps the agents running', 'Keeper agent: restarts stalled builders', 'Chart colours for the dashboard tiles']))!;
  assert.equal(a.length, 384);
  assert.ok(Math.abs(cosine(a, a) - 1) < 1e-4);
  assert.ok(cosine(a, b) > cosine(a, c) + 0.15, `${cosine(a, b)} vs ${cosine(a, c)}`);
});
