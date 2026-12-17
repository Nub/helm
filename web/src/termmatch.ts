import type { Term } from './api';

/**
 * Glossary suggestions while typing (termsuggest.tsx): which terms the word or phrase before the caret starts to
 * spell, by name, acronym or alias. Pure, so it runs per keystroke in the browser with no request.
 */

export type TermHit = { term: Term; via: string; exact: boolean };
export type TermMatch = { from: number; to: number; typed: string; hits: TermHit[] };

const MAX_WORDS = 4;
const MIN_CHARS = 2;
const MAX_HITS = 3;

/** The reference a suggestion inserts: it shows the preferred name wherever references are drawn. */
export const termRef = (t: Pick<Term, 'id' | 'name'>) => `[[${t.id}|${t.name.replace(/[\]|]/g, '')}]]`;

const keysOf = (t: Term) => [t.name, t.acronym, ...t.aliases].map((k) => k.trim().toLowerCase().replace(/\s+/g, ' ')).filter(Boolean);

/** The terms the text just before `caret` is the start of: the longest phrase (up to four words) that matches wins. */
export function matchTerms(terms: Term[], text: string, caret: number): TermMatch | null {
  if (!terms.length) return null;
  const before = text.slice(0, caret);
  // Inside an unclosed reference: leave it alone.
  if (before.lastIndexOf('[[') > before.lastIndexOf(']]')) return null;
  const lineStart = before.lastIndexOf('\n') + 1;
  const line = before.slice(lineStart);
  // Word starts on this line, nearest first.
  const starts: number[] = [];
  for (const m of line.matchAll(/(^|[\s(\["'“])(?=[^\s])/g)) starts.push(lineStart + m.index + m[1].length);
  const near = starts.slice(-MAX_WORDS).reverse();
  // A phrase ending in a space has been finished.
  if (/\s$/.test(before)) return null;
  for (const from of [...near].sort((a, b) => a - b)) {
    const typed = before.slice(from);
    const q = typed.toLowerCase().replace(/\s+/g, ' ');
    if (q.length < MIN_CHARS || typed.includes('[[')) continue;
    const hits: TermHit[] = [];
    for (const term of terms) {
      const ks = keysOf(term).filter((k) => k.startsWith(q));
      if (!ks.length) continue;
      const exact = ks.includes(q);
      hits.push({ term, via: ks.sort((a, b) => a.length - b.length)[0], exact });
    }
    if (hits.length) {
      hits.sort((a, b) => Number(b.exact) - Number(a.exact) || a.via.length - b.via.length || a.term.name.localeCompare(b.term.name));
      return { from, to: caret, typed, hits: hits.slice(0, MAX_HITS) };
    }
  }
  return null;
}

/** The text with the typed phrase replaced by the term's reference (and a space after it), and the new caret. */
export function acceptTerm(text: string, m: TermMatch, t: Term): { text: string; caret: number } {
  const ref = termRef(t) + ' ';
  const rest = text.slice(m.to);
  return { text: text.slice(0, m.from) + ref + rest.replace(/^ /, ''), caret: m.from + ref.length };
}
