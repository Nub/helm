import { all, get, run } from './db.ts';
import type { Row } from './db.ts';

// How a preview was captured (its recipe) and the near-duplicate warning for post_preview (store.ts addPreview).
// Versions of one view share a key; each keeps the recipe it was taken with, so the next shot repeats it.

/** How a preview was captured: the command, the route or viewpoint, the device, the commit shot. All optional. */
export type PreviewRecipe = { command?: string; route?: string; device?: string; commit?: string; notes?: string };

const FIELDS = ['command', 'route', 'device', 'commit', 'notes'] as const;

/** A recipe as stored (JSON with its non-empty fields), or null when it has none. */
export function recipeJson(r: PreviewRecipe | null | undefined): string | null {
  if (!r || typeof r !== 'object') return null;
  const out: Record<string, string> = {};
  for (const f of FIELDS) {
    const v = typeof r[f] === 'string' ? r[f]!.trim() : '';
    if (v) out[f] = v.slice(0, f === 'command' || f === 'notes' ? 2000 : 300);
  }
  return Object.keys(out).length ? JSON.stringify(out) : null;
}

export function parseRecipe(s: unknown): PreviewRecipe | null {
  if (typeof s !== 'string' || !s) return null;
  try {
    const r = JSON.parse(s);
    return r && typeof r === 'object' ? r : null;
  } catch {
    return null;
  }
}

/** A recipe in one line for an agent: `command` at route on device. */
export function recipeLine(r: PreviewRecipe | null): string {
  if (!r) return '';
  return [r.command && `\`${r.command}\``, r.route && `at ${r.route}`, r.device && `on ${r.device}`, r.commit && `(commit ${r.commit})`].filter(Boolean).join(' ');
}

// Words that say which shot of a view this is, not which view: dropped before titles are compared.
const SHOT_WORDS = new Set(['v', 'version', 'before', 'after', 'old', 'new', 'now', 'fixed', 'final', 'updated', 'again', 'retake', 'take', 'second', 'third', 'latest', 'the', 'a', 'an', 'of', 'and', 'with']);

function words(title: string): Set<string> {
  return new Set(
    title
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .split(' ')
      .filter((w) => w && !SHOT_WORDS.has(w) && !/^v?\d+$/.test(w)),
  );
}

/** Whether two titles name the same view: the same words once shot words and numbers are dropped, or nearly (Jaccard ≥ 0.6). */
export function similarTitles(a: string, b: string): boolean {
  if (a.trim().toLowerCase() === b.trim().toLowerCase()) return false;
  const x = words(a);
  const y = words(b);
  if (!x.size || !y.size) return false;
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  return both / (x.size + y.size - both) >= 0.6;
}

/** A key made from a title: "Menu screen (390 px)" → "menu-screen-390-px". */
export const keyFor = (title: string) =>
  title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'view';

/**
 * Before a keyless post becomes a new preview: an earlier preview on the task whose title is nearly the same, as a
 * note telling the agent the key that makes it a version. The earlier one gets that key if it had none, so the
 * suggestion works on the next post.
 */
export function duplicateNote(taskId: string | null | undefined, title: string, newId: string): string {
  if (!taskId) return '';
  const near = all('SELECT id, title, pkey FROM previews WHERE task_id = ? AND id != ? ORDER BY created_at DESC LIMIT 100', taskId, newId).find((p) => similarTitles(String(p.title), title));
  if (!near) return '';
  let key = near.pkey as string | null;
  if (!key) {
    key = keyFor(String(near.title));
    if (get('SELECT 1 AS x FROM previews WHERE task_id = ? AND pkey = ?', taskId, key)) return '';
    run('UPDATE previews SET pkey = ? WHERE id = ?', key, near.id);
  }
  return `"${title}" looks like the same view as [[${near.id}]] ("${near.title}"), so the user now has two previews of it. Next time post it with key "${key}": it becomes a new version of that one, with its history.`;
}

/** The recipe a preview row carries, for tools and the API. */
export const rowRecipe = (r: Row) => parseRecipe(r.recipe);
