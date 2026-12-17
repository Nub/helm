import { all, get, newId, now, run, tx } from './db.ts';
import type { Row } from './db.ts';
import { touchProject } from './store.ts';

/**
 * The project glossary: the terms the user and the director agreed on, so plans and work come out better (Spec:
 * Glossary). A term has one preferred name, a short meaning, an acronym and aliases (other wordings that mean it), and
 * links (Spec entries, files, other items). Name, acronym and every alias resolve, case-insensitively, to one term:
 * `term_keys` holds each wording once per project, so a wording that already belongs to another term is refused with
 * that term named. Directors edit terms (set_term), builders propose them (propose_term: the director hears of them in
 * the next batch record), the user edits them on the Glossary page. Merged terms' old ids keep resolving.
 *
 * Read by both processes (the runner's tools and prompts, the web service's API): a change to what these tables mean
 * bumps SKEW_EPOCH (skew.ts).
 */

export const NAME_MAX = 80;
export const MEANING_MAX = 400;
export const ACRONYM_MAX = 16;
export const ALIASES_MAX = 20;
export const LINKS_MAX = 12;
/** The director's prompt lists at most this many terms (most used first), within PROMPT_CHARS. */
export const PROMPT_TERMS = 80;
export const PROMPT_CHARS = 6000;
/** Below this many accepted terms the director's prompt asks it to seed the glossary. */
export const SEED_BELOW = 5;

export type Who = { name: string; agentId: string | null; threadId?: string | null };
export const USER_WHO: Who = { name: 'You', agentId: null };

export type Term = {
  id: string;
  project_id: string;
  name: string;
  meaning: string;
  acronym: string;
  aliases: string[];
  links: string[];
  proposed: boolean;
  uses: number;
  created_at: number;
  updated_at: number;
};
export type TermEvent = { ts: number; who: string; agent_id: string | null; thread_id: string | null; action: string; detail: string };

const key = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
const clean = (s: string) => s.replace(/\s+/g, ' ').trim();
const parse = (s: string): string[] => {
  try {
    const v = JSON.parse(s || '[]');
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
};

export function termOf(r: Row): Term {
  return {
    id: r.id, project_id: r.project_id, name: r.name, meaning: r.meaning, acronym: r.acronym, aliases: parse(r.aliases), links: parse(r.links),
    proposed: !!r.proposed, uses: Number(r.uses), created_at: r.created_at, updated_at: r.updated_at,
  };
}

/** A term by id (a merged term's old id gives the term it was merged into). */
export function getTerm(id: string): Term | undefined {
  const r = get('SELECT * FROM terms WHERE id = ?', id) ?? get('SELECT t.* FROM term_redirects x JOIN terms t ON t.id = x.term_id WHERE x.old_id = ?', id);
  return r ? termOf(r) : undefined;
}

/** The term a wording (name, acronym or alias, any case) or id names in this project. */
export function resolveTerm(projectId: string, wording: string): Term | undefined {
  const w = wording.trim();
  if (/^term_[0-9a-f]{10}$/.test(w)) {
    const t = getTerm(w);
    return t && t.project_id === projectId ? t : undefined;
  }
  const r = get('SELECT t.* FROM term_keys k JOIN terms t ON t.id = k.term_id WHERE k.project_id = ? AND k.key = ?', projectId, key(w));
  return r ? termOf(r) : undefined;
}

/** Every term of a project: most used first, then by name. */
export function listTerms(projectId: string): Term[] {
  return all('SELECT * FROM terms WHERE project_id = ? ORDER BY uses DESC, name COLLATE NOCASE', projectId).map(termOf);
}

export function termHistory(id: string): TermEvent[] {
  return all('SELECT ts, who, agent_id, thread_id, action, detail FROM term_history WHERE term_id = ? ORDER BY id DESC LIMIT 50', id) as TermEvent[];
}

function record(t: { id: string; project_id: string }, who: Who, action: string, detail = '') {
  run('INSERT INTO term_history (term_id, project_id, ts, who, agent_id, thread_id, action, detail) VALUES (?,?,?,?,?,?,?,?)', t.id, t.project_id, now(), who.name, who.agentId, who.threadId ?? null, action, detail.slice(0, 400));
}

/** "Name (ACR)" for messages. */
export const termLabel = (t: Pick<Term, 'name' | 'acronym'>) => `${t.name}${t.acronym ? ` (${t.acronym})` : ''}`;
export const termRef = (t: Pick<Term, 'id'>) => `[[${t.id}]]`;

/** Every wording of a term: name, acronym, aliases. */
const wordings = (t: Pick<Term, 'name' | 'acronym' | 'aliases'>) => [t.name, t.acronym, ...t.aliases].map(clean).filter(Boolean);

/** A wording of `t` that belongs to another term of the project, with that term; null when all are free. */
function clash(projectId: string, words: string[], self: string | null): { word: string; term: Term } | null {
  for (const w of words) {
    const other = resolveTerm(projectId, w);
    if (other && other.id !== self) return { word: w, term: other };
  }
  return null;
}
const clashText = (c: { word: string; term: Term }) => `"${c.word}" already belongs to ${termLabel(c.term)} ${termRef(c.term)}${c.term.proposed ? ' (proposed)' : ''}.`;

/** Rewrites the term row and its keys. Inside a transaction. */
function save(t: Term) {
  run(
    'UPDATE terms SET name = ?, meaning = ?, acronym = ?, aliases = ?, links = ?, proposed = ?, uses = ?, updated_at = ? WHERE id = ?',
    t.name, t.meaning, t.acronym, JSON.stringify(t.aliases), JSON.stringify(t.links), t.proposed ? 1 : 0, t.uses, now(), t.id,
  );
  run('DELETE FROM term_keys WHERE term_id = ?', t.id);
  for (const w of new Set(wordings(t).map(key))) run('INSERT INTO term_keys (project_id, key, term_id) VALUES (?,?,?)', t.project_id, w, t.id);
}

export type TermInput = {
  name?: string;
  meaning?: string;
  acronym?: string;
  /** Replaces the aliases. */
  aliases?: string[];
  add_aliases?: string[];
  remove_aliases?: string[];
  /** Replaces the links. */
  links?: string[];
  /** Accept a proposed term (or put one back to proposed). */
  proposed?: boolean;
};
export type Result = { term: Term; note?: string } | { error: string };

function check(t: Term): string | null {
  if (!t.name) return 'Give the term a name.';
  if (t.name.length > NAME_MAX) return `A name is at most ${NAME_MAX} characters.`;
  if (t.meaning.length > MEANING_MAX) return `A meaning is one or two sentences: at most ${MEANING_MAX} characters.`;
  if (t.acronym.length > ACRONYM_MAX || /\s/.test(t.acronym)) return `An acronym is one word of at most ${ACRONYM_MAX} characters.`;
  if (t.aliases.length > ALIASES_MAX) return `At most ${ALIASES_MAX} aliases.`;
  if (t.aliases.some((a) => a.length > NAME_MAX)) return `An alias is at most ${NAME_MAX} characters.`;
  if (t.links.length > LINKS_MAX) return `At most ${LINKS_MAX} links.`;
  return null;
}

/** The aliases a term keeps: no duplicates of its name, acronym or one another (case-insensitive). */
function tidy(t: Term): Term {
  const seen = new Set([key(t.name), key(t.acronym)]);
  const aliases: string[] = [];
  for (const a of t.aliases.map(clean).filter(Boolean)) {
    if (seen.has(key(a))) continue;
    seen.add(key(a));
    aliases.push(a);
  }
  const links = [...new Set(t.links.map((l) => l.trim().replace(/^\[\[([^\]|]+)(?:\|[^\]]*)?\]\]$/, '$1')).filter(Boolean))];
  return { ...t, name: clean(t.name), meaning: t.meaning.trim(), acronym: clean(t.acronym), aliases, links };
}

/** Creates a term. Refused when one of its wordings already names a term, which is named. */
export function createTerm(projectId: string, input: TermInput, who: Who, opts: { proposed?: boolean } = {}): Result {
  const t: Term = tidy({
    id: newId('term'), project_id: projectId, name: input.name ?? '', meaning: input.meaning ?? '', acronym: input.acronym ?? '',
    aliases: [...(input.aliases ?? []), ...(input.add_aliases ?? [])], links: input.links ?? [], proposed: !!opts.proposed, uses: 0, created_at: now(), updated_at: now(),
  });
  const bad = check(t);
  if (bad) return { error: bad };
  if (!t.meaning) return { error: 'Give the meaning: one or two sentences.' };
  const c = clash(projectId, wordings(t), null);
  if (c) return { error: `${clashText(c)} Change that term instead (add an alias), or pick another wording.` };
  tx(() => {
    run('INSERT INTO terms (id, project_id, name, created_at, updated_at, proposed, noted) VALUES (?,?,?,?,?,?,?)', t.id, projectId, t.name, t.created_at, t.updated_at, t.proposed ? 1 : 0, t.proposed ? 0 : 1);
    save(t);
    record(t, who, opts.proposed ? 'proposed' : 'created', termLabel(t));
  });
  touchProject(projectId);
  return { term: getTerm(t.id)! };
}

/** Changes a term: its fields, aliases added or removed, links, accepted. A wording that names another term is refused. */
export function updateTerm(id: string, input: TermInput, who: Who): Result {
  const cur = getTerm(id);
  if (!cur) return { error: `No term ${id}.` };
  const drop = new Set((input.remove_aliases ?? []).map(key));
  const next = tidy({
    ...cur,
    name: input.name ?? cur.name,
    meaning: input.meaning ?? cur.meaning,
    acronym: input.acronym ?? cur.acronym,
    aliases: [...(input.aliases ?? cur.aliases), ...(input.add_aliases ?? [])].filter((a) => !drop.has(key(a))),
    links: input.links ?? cur.links,
    proposed: input.proposed ?? cur.proposed,
  });
  // A renamed term keeps its old name as an alias, so what was said before still finds it.
  if (input.name && key(input.name) !== key(cur.name) && !drop.has(key(cur.name))) next.aliases = tidy({ ...next, aliases: [...next.aliases, cur.name] }).aliases;
  const bad = check(next);
  if (bad) return { error: bad };
  if (!next.meaning) return { error: 'A term keeps its meaning: give one or two sentences.' };
  const c = clash(cur.project_id, wordings(next), cur.id);
  if (c) return { error: `${clashText(c)} Merge the two (merge) if they are the same thing, or pick another wording.` };
  const changes: string[] = [];
  if (next.name !== cur.name) changes.push(`renamed from "${cur.name}"`);
  if (next.meaning !== cur.meaning) changes.push('meaning');
  if (next.acronym !== cur.acronym) changes.push(next.acronym ? `acronym ${next.acronym}` : 'acronym removed');
  const added = next.aliases.filter((a) => !cur.aliases.some((b) => key(a) === key(b)));
  const removed = cur.aliases.filter((a) => !next.aliases.some((b) => key(a) === key(b)));
  if (added.length) changes.push(`alias ${added.map((a) => `"${a}"`).join(', ')} added`);
  if (removed.length) changes.push(`alias ${removed.map((a) => `"${a}"`).join(', ')} removed`);
  if (JSON.stringify(next.links) !== JSON.stringify(cur.links)) changes.push('links');
  const accepted = cur.proposed && !next.proposed;
  if (!changes.length && !accepted) return { term: cur, note: 'Nothing changed.' };
  tx(() => {
    save({ ...next, uses: cur.uses + added.length });
    if (accepted) run('UPDATE terms SET noted = 1 WHERE id = ?', id);
    record(cur, who, accepted && !changes.length ? 'accepted' : accepted ? 'accepted and changed' : 'changed', changes.join('; '));
  });
  touchProject(cur.project_id);
  return { term: getTerm(id)! };
}

/**
 * Merges `fromId` into `intoId`: the merged term's name, acronym and aliases become aliases of the one kept, its links
 * and uses join it, its history moves over, and its id keeps resolving to the one kept.
 */
export function mergeTerms(intoId: string, fromId: string, who: Who): Result {
  const into = getTerm(intoId);
  const from = getTerm(fromId);
  if (!into || !from) return { error: `No term ${!into ? intoId : fromId}.` };
  if (into.id === from.id) return { error: 'A term cannot be merged into itself.' };
  if (into.project_id !== from.project_id) return { error: 'Both terms must be in the same project.' };
  const next = tidy({
    ...into,
    acronym: into.acronym || from.acronym,
    aliases: [...into.aliases, from.name, ...(into.acronym && from.acronym ? [from.acronym] : []), ...from.aliases],
    links: [...into.links, ...from.links],
    uses: into.uses + from.uses,
  });
  next.links = next.links.slice(0, LINKS_MAX);
  next.aliases = next.aliases.slice(0, ALIASES_MAX);
  tx(() => {
    run('DELETE FROM term_keys WHERE term_id = ?', from.id);
    run('UPDATE term_history SET term_id = ? WHERE term_id = ?', into.id, from.id);
    run('UPDATE term_redirects SET term_id = ? WHERE term_id = ?', into.id, from.id);
    run('INSERT OR REPLACE INTO term_redirects (old_id, term_id) VALUES (?,?)', from.id, into.id);
    run('DELETE FROM terms WHERE id = ?', from.id);
    save(next);
    record(into, who, 'merged', `${termLabel(from)} merged into it`);
  });
  touchProject(into.project_id);
  return { term: getTerm(into.id)! };
}

export function removeTerm(id: string, who: Who): Result {
  const t = getTerm(id);
  if (!t) return { error: `No term ${id}.` };
  tx(() => {
    run('DELETE FROM term_keys WHERE term_id = ?', t.id);
    run('DELETE FROM term_redirects WHERE term_id = ?', t.id);
    run('DELETE FROM term_history WHERE term_id = ?', t.id);
    run('DELETE FROM terms WHERE id = ?', t.id);
  });
  void who;
  touchProject(t.project_id);
  return { term: t };
}

/** One line per term: "Name (ACR; also a, b) [[term_x]]: meaning". */
export function termLine(t: Term, withRef = true): string {
  const extra = [t.acronym, t.aliases.length ? `also ${t.aliases.join(', ')}` : ''].filter(Boolean).join('; ');
  return `- ${t.name}${extra ? ` (${extra})` : ''}${withRef ? ` ${termRef(t)}` : ''}${t.proposed ? ' [proposed]' : ''}: ${t.meaning.replace(/\s+/g, ' ')}`;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The terms a text uses: a name or alias anywhere as whole words, any case; an acronym as written (upper case in prose,
 * so "UI" is found and the word "ui" in a path is not).
 */
export function termsIn(projectId: string, text: string): Term[] {
  if (!text.trim()) return [];
  const lower = text.toLowerCase();
  return listTerms(projectId).filter((t) => {
    if (t.acronym && new RegExp(`(?<![\\w-])${escapeRe(t.acronym)}(?![\\w-])`).test(text)) return true;
    return [t.name, ...t.aliases].some((w) => w && lower.includes(w.toLowerCase()) && new RegExp(`(?<![\\w-])${escapeRe(w.toLowerCase())}(?![\\w-])`).test(lower));
  });
}

/** Counts a use of each term (a brief named it): the director's prompt lists the most used first. */
export function countUses(ids: string[]) {
  for (const id of ids) run('UPDATE terms SET uses = uses + 1 WHERE id = ?', id);
}

/** The terms a task's text uses, for its builder's brief: one line each; '' when none. */
export function briefTerms(t: Row): string {
  const found = termsIn(t.project_id, `${t.title ?? ''}\n${t.description ?? ''}`).filter((x) => !x.proposed);
  if (!found.length) return '';
  countUses(found.map((x) => x.id));
  return `Terms this task uses (the project glossary; write them by these names):\n${found.slice(0, 20).map((x) => termLine(x, false)).join('\n')}`;
}

/** The director's Glossary section: what it is for, how to keep it, then the terms (capped, most used first). */
export function glossaryPrompt(projectId: string): string {
  const terms = listTerms(projectId).filter((t) => !t.proposed);
  const proposed = listTerms(projectId).filter((t) => t.proposed);
  const lines: string[] = [];
  let used = 0;
  for (const t of terms.slice(0, PROMPT_TERMS)) {
    const l = termLine(t);
    if (used + l.length > PROMPT_CHARS) break;
    lines.push(l);
    used += l.length + 1;
  }
  const left = terms.length - lines.length;
  return [
    `# Glossary`,
    `The project's agreed terms ([[page:glossary]]): one preferred name each, with its acronym, the other wordings that mean it, and its meaning. They are there so the user and you mean the same thing by the same words, which makes for better plans. Use them as the behaviour in your role says; set_term edits them, list_terms and find (kind term) look them up. A term is referenced as [[term_…]] and shows as its name, opening its card on tap.`,
    lines.length ? lines.join('\n') : '(No terms yet.)',
    terms.length < SEED_BELOW ? `The glossary has only ${terms.length} term${terms.length === 1 ? '' : 's'}: seed it now (set_term) with the names the Spec and your recent conversation with the user keep using.` : '',
    left > 0 ? `${left} more term${left === 1 ? '' : 's'} not shown: list_terms has them all.` : '',
    proposed.length ? `Proposed by builders, not yet accepted (set_term accepts, merges or removes): ${proposed.slice(0, 20).map((t) => `${t.name} ${termRef(t)}`).join(', ')}.` : '',
  ].filter(Boolean).join('\n');
}

/** Terms builders proposed since the last batch record, as lines for it; marks them told. '' when none. */
export function takeProposals(projectId: string): string {
  const rows = all('SELECT * FROM terms WHERE project_id = ? AND proposed = 1 AND noted = 0 ORDER BY created_at', projectId);
  if (!rows.length) return '';
  run('UPDATE terms SET noted = 1 WHERE project_id = ? AND proposed = 1 AND noted = 0', projectId);
  const lines = rows.map((r) => {
    const t = termOf(r);
    const h = get("SELECT who, thread_id FROM term_history WHERE term_id = ? AND action = 'proposed' ORDER BY id LIMIT 1", t.id);
    return `${termLine(t)}${h ? ` (by ${h.who}${h.thread_id ? ` on [[${h.thread_id}]]` : ''})` : ''}`;
  });
  return `Terms proposed for the glossary (accept, merge or remove with set_term):\n${lines.join('\n')}`;
}

/** list_terms: every term, or those matching a wording (exact first, then any part of a name, alias or meaning). */
export function renderTerms(projectId: string, query?: string): string {
  const terms = listTerms(projectId);
  if (!terms.length) return 'The glossary is empty.';
  if (!query?.trim()) return `${terms.length} term${terms.length === 1 ? '' : 's'}, most used first:\n${terms.map((t) => termLine(t)).join('\n')}`;
  const exact = resolveTerm(projectId, query);
  const q = key(query);
  const near = terms.filter((t) => t.id !== exact?.id && [t.name, t.acronym, ...t.aliases, t.meaning].some((w) => w.toLowerCase().includes(q)));
  if (!exact && !near.length) return `No term matches "${query}".`;
  return [exact ? `"${query}" is ${termLabel(exact)}:\n${termLine(exact)}` : `No term is called "${query}".`, near.length ? `Also matching:\n${near.map((t) => termLine(t)).join('\n')}` : ''].filter(Boolean).join('\n');
}

/** For the term card and the page: a term with its history. */
export function termDetail(id: string) {
  const t = getTerm(id);
  return t ? { ...t, history: termHistory(t.id) } : undefined;
}
