import { tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { get } from './db.ts';
import { ACRONYM_MAX, ALIASES_MAX, LINKS_MAX, MEANING_MAX, NAME_MAX, createTerm, mergeTerms, removeTerm, renderTerms, resolveTerm, termLabel, termLine, termRef, updateTerm } from './glossary.ts';
import type { Result, Who } from './glossary.ts';
import type { ToolAccess } from './tools.ts';

const ok = (text: string) => ({ content: [{ type: 'text' as const, text }] });
const fail = (text: string) => ({ content: [{ type: 'text' as const, text }], isError: true });

const wording = z.string().min(1).max(NAME_MAX);
const fields = {
  meaning: z.string().max(MEANING_MAX).optional().describe('What it means, in one or two plain sentences'),
  acronym: z.string().max(ACRONYM_MAX).optional().describe('Its acronym, if it has one ("" removes it)'),
  aliases: z.array(wording).max(ALIASES_MAX).optional().describe('Other wordings that mean the same thing (replaces the list)'),
  links: z.array(z.string().min(1).max(300)).max(LINKS_MAX).optional().describe('What it is about: Spec entry ids, file paths, other items (replaces the list)'),
};

/**
 * The glossary tools (glossary.ts): list_terms for everyone, set_term for the director, propose_term for everyone
 * else (the director hears of proposals in the next batch record, not by being woken).
 */
export function glossaryTools(agentId: string, access: ToolAccess) {
  const me = () => get('SELECT id, name, project_id, task_id FROM agents WHERE id = ?', agentId)!;
  const who = (thread?: string): Who => {
    const a = me();
    return { name: a.name, agentId, threadId: thread || a.task_id || null };
  };
  const done = (r: Result, verb: string) => ('error' in r ? fail(r.error) : ok(r.note ?? `${verb} ${termRef(r.term)}:\n${termLine(r.term, false)}`));
  const tools: any[] = [
    tool(
      'list_terms',
      "The project glossary: each term's preferred name, acronym, other wordings and meaning, most used first. With query: the term that wording names (name, acronym or alias, any case), then terms that mention it.",
      { query: z.string().max(NAME_MAX).optional().describe('A wording to look up') },
      async ({ query }) => ok(renderTerms(me().project_id, query)),
    ),
  ];
  if (access.manager) {
    tools.push(
      tool(
        'set_term',
        `Keep the project glossary: create a term (name and meaning), change one (term: its id or any wording of it; give only what changes), add or remove aliases, accept a builder's proposed term (accept: true), merge others into it (merge: their ids or wordings; their names, acronyms and aliases become its aliases and their references open it), or remove it. Name, acronym and aliases resolve case-insensitively to one term, so a wording that already belongs to another term is refused with that term named: merge them if they are the same thing. Keep it small: terms that recur and matter, not every noun.`,
        {
          term: z.string().max(NAME_MAX).optional().describe('The term to change: its id ([[term_…]]) or any wording of it. Leave out to create one'),
          name: wording.optional().describe('The preferred name (creating, or renaming: the old name becomes an alias)'),
          ...fields,
          add_aliases: z.array(wording).max(ALIASES_MAX).optional().describe('Wordings to add as aliases'),
          remove_aliases: z.array(wording).max(ALIASES_MAX).optional().describe('Aliases to remove'),
          accept: z.boolean().optional().describe("Accept a builder's proposed term"),
          merge: z.array(z.string().max(NAME_MAX)).max(10).optional().describe('Terms to merge into this one (ids or wordings)'),
          remove: z.boolean().optional().describe('Remove the term'),
          thread: z.string().optional().describe('The task or discussion this came up in (its history shows it); default: your current task'),
        },
        async (input) => {
          const pid = me().project_id;
          const by = who(input.thread);
          if (!input.term) {
            if (input.remove || input.merge?.length) return fail('Name the term (term) to merge into or remove.');
            if (!input.name || !input.meaning) return fail('To create a term give its name and meaning; to change one, name it in term.');
            return done(createTerm(pid, input, by), 'Created');
          }
          const t = resolveTerm(pid, input.term);
          if (!t) return fail(`No term is called "${input.term}". Leave term out to create one (name, meaning); list_terms shows them all.`);
          if (input.remove) {
            const r = removeTerm(t.id, by);
            return 'error' in r ? fail(r.error) : ok(`Removed ${termLabel(t)}.`);
          }
          const merged: string[] = [];
          for (const m of input.merge ?? []) {
            const other = resolveTerm(pid, m);
            if (!other) return fail(`No term is called "${m}"${merged.length ? ` (merged so far: ${merged.join(', ')})` : ''}.`);
            if (other.id === t.id) continue;
            const r = mergeTerms(t.id, other.id, by);
            if ('error' in r) return fail(r.error);
            merged.push(termLabel(other));
          }
          const { term: _t, merge: _m, remove: _r, accept, thread: _th, ...change } = input;
          const r = updateTerm(t.id, { ...change, ...(accept ? { proposed: false } : {}) }, by);
          if ('error' in r) return fail(merged.length ? `Merged ${merged.join(', ')}; then: ${r.error}` : r.error);
          return ok(`${merged.length ? `Merged ${merged.join(', ')} into it. ` : ''}${r.note && !merged.length ? r.note : 'Saved'} ${termRef(r.term)}:\n${termLine(r.term, false)}`);
        },
      ),
    );
  } else {
    tools.push(
      tool(
        'propose_term',
        "Propose a term for the project glossary when your task names something new that will recur (a concept, a part, a convention) and no term covers it (list_terms). The director accepts, merges or removes it; it hears of it in the next batch record. A wording that already belongs to a term is refused with that term named: use that name instead.",
        {
          name: wording.describe('The preferred name'),
          meaning: z.string().min(1).max(MEANING_MAX).describe('What it means, in one or two plain sentences'),
          acronym: fields.acronym,
          aliases: fields.aliases,
          links: fields.links,
        },
        async (input) => {
          const r = createTerm(me().project_id, input, who(), { proposed: true });
          return 'error' in r ? fail(r.error) : ok(`Proposed ${termRef(r.term)}; the director decides on it.`);
        },
      ),
    );
  }
  return tools;
}
