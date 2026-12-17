import './testenv.ts';
// The GitHub line on Home (github.ts): which repository a project is, what gh answers become, and the 10-minute
// cache with background refresh. `node --test server/github.test.ts`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseGitHubRepo, repoFor, fetchLine, lineCache, type Exec } from './github.ts';

test('origin parsing: ssh, https, non-GitHub, none', () => {
  assert.equal(parseGitHubRepo('git@github.com:acme/widget.git'), 'acme/widget');
  assert.equal(parseGitHubRepo('git@github.com:acme/widget'), 'acme/widget');
  assert.equal(parseGitHubRepo('ssh://git@github.com/acme/widget.git'), 'acme/widget');
  assert.equal(parseGitHubRepo('https://github.com/acme/widget.git\n'), 'acme/widget');
  assert.equal(parseGitHubRepo('https://token@github.com/acme/my.repo'), 'acme/my.repo');
  assert.equal(parseGitHubRepo('https://github.com/acme/widget/'), 'acme/widget');
  assert.equal(parseGitHubRepo('acme/widget'), 'acme/widget');
  assert.equal(parseGitHubRepo('git@gitlab.com:acme/widget.git'), null);
  assert.equal(parseGitHubRepo('https://gitlab.com/acme/widget'), null);
  assert.equal(parseGitHubRepo('https://github.com.evil.example/acme/widget'), null);
  assert.equal(parseGitHubRepo('https://github.com/acme/widget/pulls'), null);
  assert.equal(parseGitHubRepo('/srv/git/widget.git'), null);
  assert.equal(parseGitHubRepo('gitlab.com/widget'), null);
  assert.equal(parseGitHubRepo(''), null);
  assert.equal(parseGitHubRepo(null), null);
});

/** A stand-in for git and gh: answers by the first matching argument. */
const fake = (answers: Record<string, string | null>, calls: string[] = []): Exec => async (cmd, args) => {
  const line = [cmd, ...args].join(' ');
  calls.push(line);
  for (const [k, v] of Object.entries(answers)) if (line.includes(k)) return v === null ? { ok: false, stdout: '' } : { ok: true, stdout: v };
  return { ok: false, stdout: '' };
};

test('repoFor: the hand-set repository, else origin, else none', async () => {
  assert.equal(await repoFor('/p', null, fake({ 'get-url origin': 'git@github.com:a/b.git\n' })), 'a/b');
  assert.equal(await repoFor('/p', 'c/d', fake({ 'get-url origin': 'git@github.com:a/b.git\n' })), 'c/d');
  assert.equal(await repoFor('/p', '', fake({ 'get-url origin': null })), null);
  assert.equal(await repoFor('/p', 'https://github.com/c/d', fake({ 'get-url origin': null })), 'c/d');
  assert.equal(await repoFor('/p', null, fake({ 'get-url origin': 'https://gitlab.com/a/b' })), null);
});

const META = JSON.stringify({ data: { repository: { url: 'https://github.com/a/b', pushedAt: '2026-11-20T10:00:00Z', defaultBranchRef: { name: 'main' }, pullRequests: { totalCount: 3 }, issues: { totalCount: 7 } } } });

test('fetchLine: counts, last push, CI and unpushed', async () => {
  const calls: string[] = [];
  const line = await fetchLine('/p', null, fake({
    'get-url origin': 'git@github.com:a/b.git',
    'api graphql': META,
    'actions/runs?branch=main': JSON.stringify({ workflow_runs: [{ status: 'completed', conclusion: 'failure', html_url: 'https://github.com/a/b/actions/runs/1' }] }),
    'git remote': 'origin\n',
    'rev-list': '2\n',
  }, calls));
  assert.deepEqual(line, { repo: 'a/b', url: 'https://github.com/a/b', unpushed: 2, pushedAt: Date.parse('2026-11-20T10:00:00Z'), prs: 3, issues: 7, ci: { state: 'failure', url: 'https://github.com/a/b/actions/runs/1' } });
  // Read only: gh is asked through `api` GETs and a GraphQL query, nothing else.
  for (const c of calls.filter((c) => !c.startsWith('git '))) assert.match(c, /^\S*gh api /);
  assert.ok(!calls.some((c) => / (-X|--method) |^git push/.test(c)));
});

test('fetchLine: no remote hides unpushed; a running or missing CI run', async () => {
  const running = await fetchLine('/p', 'a/b', fake({ 'api graphql': META, 'actions/runs': JSON.stringify({ workflow_runs: [{ status: 'in_progress', conclusion: null, html_url: 'u' }] }), 'git remote': '' }));
  assert.equal(running?.unpushed, null);
  assert.deepEqual(running?.ci, { state: 'running', url: 'u' });
  const none = await fetchLine('/p', 'a/b', fake({ 'api graphql': META, 'actions/runs': JSON.stringify({ workflow_runs: [] }) }));
  assert.equal(none?.ci, null);
});

test('fetchLine: gh missing, not logged in or no access gives null; no repository asks gh nothing', async () => {
  assert.equal(await fetchLine('/p', 'a/b', fake({ 'api graphql': null })), null);
  assert.equal(await fetchLine('/p', 'a/b', fake({ 'api graphql': '{"data":{"repository":null}}' })), null);
  const calls: string[] = [];
  assert.equal(await fetchLine('/p', null, fake({ 'get-url origin': null }, calls)), null);
  assert.ok(!calls.some((c) => c.includes(' api ')));
});

test('cache: first ask waits, then cached for the TTL, then stale-while-refresh; failures are null', async () => {
  let t = 0;
  let n = 0;
  let fail = false;
  const c = lineCache(async (k: string) => {
    n++;
    if (fail) throw new Error('gh');
    return `${k}${n}`;
  }, 1000, () => t);
  assert.equal(await c.get('p'), 'p1');
  t = 999;
  assert.equal(await c.get('p'), 'p1');
  assert.equal(n, 1);
  t = 1000;
  assert.equal(await c.get('p'), 'p1'); // stale: old value now, refresh behind it
  await new Promise((r) => setImmediate(r));
  assert.equal(n, 2);
  assert.equal(await c.get('p'), 'p2');
  fail = true;
  t = 5000;
  assert.equal(await c.get('p'), 'p2');
  await new Promise((r) => setImmediate(r));
  assert.equal(await c.get('p'), null);
  // Concurrent first asks share one fetch; forget starts over.
  fail = false;
  const before = n;
  const [a, b] = await Promise.all([c.get('q'), c.get('q')]);
  assert.equal(a, b);
  assert.equal(n, before + 1);
  c.forget('q');
  assert.equal(await c.get('q'), `q${before + 2}`);
});
