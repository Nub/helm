import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { get } from './db.ts';
import type { Row } from './db.ts';
import { touchesOf } from './subagents.ts';
import { relatedHits } from './related.ts';

/**
 * "Start here" in a builder's brief (freshworker.ts): the files a task most likely needs, with the line ranges of the
 * functions it names, so the builder greps and reads ranges instead of whole files. server/checks/readingcost.ts
 * measured the reading this aims at: a third of what builders read came from files they never changed or cited, and
 * whole-file reads were unused twice as often as ranges.
 *
 * Files, in order: the task's touches, the paths its text names, then the files its related past tasks changed (their
 * commits, by task id). Functions: the identifiers its text names (`backticked`, camelCase, CONST_CASE), found where
 * they are defined in those files or, by git grep, elsewhere in the project. All from the project's main checkout;
 * nothing here is required to exist, and git errors leave the list shorter.
 */

export const START_MAX_FILES = 10;
const MAX_IDENTS = 12;
const MAX_FROM_RELATED = 4;
const RELATED_SPREAD = 12;
const NOISE = /(^|\/)(package-lock\.json|package\.json|Cargo\.lock|yarn\.lock|pnpm-lock\.yaml|flake\.lock)$/;

const git = (dir: string, args: string[]): string => {
  try {
    return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', timeout: 3000, maxBuffer: 1 << 22, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return '';
  }
};

/** Paths named in a task's text: at least one folder and an extension. */
export function namedPaths(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/(?:^|[\s`'"(\[])((?:[\w.-]+\/)+[\w.-]*\w\.\w+)(?::\d+)?/g)) if (!m[1].startsWith('http') && !m[1].includes('//')) out.add(m[1].replace(/^\.\//, ''));
  return [...out];
}

/** Identifiers a task's text names: `backticked` names, camelCase words and CONST_CASE words. */
export function namedIdents(text: string): string[] {
  const out = new Set<string>();
  // A plain lowercase word in backticks (`head`, `events`) is too often a command or a table: only code-looking ones, or calls.
  for (const m of text.matchAll(/`([A-Za-z_]\w{2,})(\(\))?`/g)) if (m[2] || /[A-Z_0-9]/.test(m[1])) out.add(m[1]);
  for (const m of text.matchAll(/\b([a-z]+[A-Z]\w*)\b/g)) out.add(m[1]);
  for (const m of text.matchAll(/\b([A-Z][A-Z0-9]*_[A-Z0-9_]+)\b/g)) out.add(m[1]);
  return [...out].slice(0, MAX_IDENTS);
}

const DEF = (name: string) => new RegExp(`^\\s*(export\\s+)?(default\\s+)?(pub(\\([\\w:]+\\))?\\s+)?(async\\s+)?(function\\*?|const|let|var|class|interface|type|enum|fn|def|struct|trait|impl|mod)\\s+${name}\\b`);
const TOP_LEVEL = /^(export |async |function|const |let |class |interface |type |enum |pub |fn |def |struct |impl |mod |\/\*\*|\/\/\/)/;

/** The line range (1-based) of a definition starting at index i: to its closing bracket at column 0, or the line before the next top-level item. */
function rangeAt(lines: string[], i: number): [number, number] {
  const cap = Math.min(lines.length, i + 200);
  if (/[;,]\s*$/.test(lines[i]) && !/[{(\[]\s*[;,]?\s*$/.test(lines[i])) return [i + 1, i + 1];
  for (let j = i + 1; j < cap; j++) {
    if (/^[}\])]/.test(lines[j])) return [i + 1, j + 1];
    if (TOP_LEVEL.test(lines[j])) {
      let k = j - 1;
      while (k > i && !lines[k].trim()) k--;
      return [i + 1, k + 1];
    }
  }
  return [i + 1, cap];
}

type Entry = { path: string; lines?: number; why?: string; defs: string[] };

/** The "Start here" block of a task's brief, or '' when nothing is known. */
export function startHere(t: Row): string {
  const project = get('SELECT path FROM projects WHERE id = ?', t.project_id);
  const root = String(project?.path ?? '');
  if (!root || !existsSync(root)) return '';
  const text = [t.title, t.description, t.check_how].filter(Boolean).join('\n');
  const isGit = existsSync(join(root, '.git'));
  const entries = new Map<string, Entry>();
  const addFile = (p: string, why?: string) => {
    if (entries.size >= START_MAX_FILES || entries.has(p) || NOISE.test(p)) return;
    entries.set(p, { path: p, why, defs: [] });
  };

  // Touches: a folder or glob expands to the files git has there (a few); a file that does not exist yet is listed as new.
  for (const tp of touchesOf(t)) {
    const clean = tp.replace(/\/+$/, '');
    if (/[*?]/.test(clean) || (existsSync(join(root, clean)) && statSync(join(root, clean)).isDirectory())) {
      const files = isGit ? git(root, ['ls-files', '--', /[*?]/.test(clean) ? clean : `${clean}/*`]).split('\n').filter(Boolean) : [];
      if (files.length && files.length <= 4) files.forEach((f) => addFile(f));
      else addFile(clean, files.length ? `${files.length} files` : 'new');
    } else addFile(clean);
  }
  for (const p of namedPaths(text)) if (existsSync(join(root, p))) addFile(p);

  // Files the related past tasks changed: each task's files weigh 1 / how many it changed, so a focused change counts
  // more than a sweeping one, and one past the RELATED_SPREAD files says little about this task.
  if (isGit) {
    const counts = new Map<string, { n: number; task: string }>();
    for (const h of relatedHits(t)) {
      if (h.kind !== 'task') continue;
      const files = [...new Set(git(root, ['log', '-n', '20', '--fixed-strings', `--grep=${h.row.id}`, '--name-only', '--format=', 'HEAD']).split('\n'))].filter((f) => f && !NOISE.test(f) && !/\.test\.\w+$/.test(f));
      if (files.length > RELATED_SPREAD) continue;
      for (const f of files) if (existsSync(join(root, f))) counts.set(f, { n: (counts.get(f)?.n ?? 0) + 1 / files.length, task: counts.get(f)?.task ?? h.row.id });
    }
    const ranked = [...counts].sort((a, b) => b[1].n - a[1].n).slice(0, MAX_FROM_RELATED);
    for (const [f, c] of ranked) addFile(f, `changed by [[${c.task}]]`);
  }

  // Identifiers: where they are defined, in the listed files first, else anywhere git knows.
  const idents = namedIdents(text);
  const found = new Set<string>();
  const readLines = (p: string) => {
    try {
      return readFileSync(join(root, p), 'utf8').replace(/\n$/, '').split('\n');
    } catch {
      return null;
    }
  };
  const defsIn = (e: Entry, lines: string[], names: string[]) => {
    for (const name of names) {
      const re = DEF(name);
      const i = lines.findIndex((l) => re.test(l));
      if (i < 0) continue;
      const [a, b] = rangeAt(lines, i);
      e.defs.push(a === b ? `${name} ${a}` : `${name} ${a}–${b}`);
      found.add(name);
    }
  };
  for (const e of entries.values()) {
    const lines = existsSync(join(root, e.path)) && statSync(join(root, e.path)).isFile() ? readLines(e.path) : null;
    if (!lines) continue;
    e.lines = lines.length;
    defsIn(e, lines, idents);
  }
  const rest = idents.filter((n) => !found.has(n));
  if (isGit && rest.length) {
    const pattern = `^\\s*(export\\s+)?(default\\s+)?(pub(\\([a-z:]+\\))?\\s+)?(async\\s+)?(function\\*?|const|let|var|class|interface|type|enum|fn|def|struct|trait)\\s+(${rest.join('|')})\\b`;
    const hits = git(root, ['grep', '-n', '-I', '-E', pattern]).split('\n').filter(Boolean);
    const byFile = new Map<string, string[]>();
    for (const h of hits) {
      const f = h.slice(0, h.indexOf(':'));
      if (/\.test\.\w+$/.test(f)) continue;
      const names = rest.filter((n) => DEF(n).test(h.slice(h.indexOf(':', f.length + 1) + 1)));
      byFile.set(f, [...new Set([...(byFile.get(f) ?? []), ...names])]);
    }
    for (const [f, names] of byFile) {
      if (entries.size >= START_MAX_FILES && !entries.has(f)) break;
      addFile(f);
      const e = entries.get(f);
      const lines = e && readLines(f);
      if (!e || !lines) continue;
      e.lines = lines.length;
      defsIn(e, lines, names.filter((n) => !found.has(n)));
    }
  }

  if (!entries.size) return '';
  const lines = [...entries.values()].map((e) => {
    const about = [e.lines ? `${e.lines} lines` : existsSync(join(root, e.path)) ? '' : 'new', e.why && e.why !== 'new' ? e.why : ''].filter(Boolean).join('; ');
    return `- ${e.path}${about ? ` (${about})` : ''}${e.defs.length ? `: ${e.defs.join(', ')}` : ''}`;
  });
  return `Start here (from its touches, the files it names, related past work and the code it names; line numbers are the main line's): grep in these, then read the ranges you need.\n${lines.join('\n')}`;
}
