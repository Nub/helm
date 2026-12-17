// Glossary suggestions while typing (web/src/termmatch.ts). `node --test web/test/termmatch.test.ts`
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { acceptTerm, matchTerms, termRef } from '../src/termmatch.ts';

const t = (id: string, name: string, acronym = '', aliases: string[] = []) => ({ id, name, acronym, aliases, meaning: `${name} means`, project_id: 'p', links: [], proposed: false, uses: 0, created_at: 1, updated_at: 1 }) as any;
const terms = [t('term_aaaaaaaaaa', 'Live update', 'LU', ['hot swap', 'in place update']), t('term_bbbbbbbbbb', 'Runner', '', ['agent host']), t('term_cccccccccc', 'Release branch')];
const m = (s: string, caret = s.length) => matchTerms(terms, s, caret);

test('prefix match on name, from two characters, any case', () => {
  assert.equal(m('the Run')?.hits[0].term.id, 'term_bbbbbbbbbb');
  assert.equal(m('RUNN')?.typed, 'RUNN');
  assert.equal(m('r'), null);
});
test('acronym and alias match', () => {
  assert.equal(m('use lu')?.hits[0].term.id, 'term_aaaaaaaaaa');
  assert.equal(m('a hot sw')?.hits[0].via, 'hot swap');
});
test('multi-word alias takes the whole phrase, not just the last word', () => {
  const r = m('do an in place up')!;
  assert.equal(r.typed, 'in place up');
  assert.equal(r.hits[0].term.id, 'term_aaaaaaaaaa');
});
test('no suggestion after a finished word, inside a reference, or for no match', () => {
  assert.equal(m('Runner '), null);
  assert.equal(m('see [[term_aaaaaaaaaa|Run'), null);
  assert.equal(m('zzz'), null);
  assert.equal(m('first line\nxy'), null);
});
test('accepting replaces the typed phrase with the reference', () => {
  const s = 'use the hot sw now';
  const r = matchTerms(terms, s, 'use the hot sw'.length)!;
  const a = acceptTerm(s, r, terms[0]);
  assert.equal(a.text, `use the ${termRef(terms[0])} now`);
  assert.equal(a.text.slice(a.caret - 1, a.caret), ' ');
});
