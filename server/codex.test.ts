import { SCRATCH } from './testenv.ts';
// GPT through Codex (codex.ts) against a stand-in Codex binary: a call with its answer, session and tokens logged in
// gpt_calls; the plan's usage limit returned as 'limit'; no sign-in refused without starting Codex; sign-in status and
// the device-code sign-in; resume and images passed through. `node --test server/codex.test.ts`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const ARGS = join(SCRATCH, 'codex-args.jsonl');
const standin = join(SCRATCH, 'codex-standin.mjs');
// CODEX_FAKE picks the answer: ok, limit (the plan's usage limit), fail (another error), auth (signed out), image (also
// writes a generated image). `login status` answers from auth.json; `login --device-auth` prints a link and a code.
writeFileSync(
  standin,
  `#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const home = process.env.CODEX_HOME;
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
if (args[0] === 'login' && args[1] === 'status') {
  if (!existsSync(home + '/auth.json')) { console.error('Not logged in'); process.exit(1); }
  console.error('Logged in using ChatGPT'); process.exit(0);
}
if (args[0] === 'login') {
  console.log('\\x1b[94mhttps://auth.openai.com/codex/device\\x1b[0m');
  console.log('   \\x1b[94mAB12-CD345\\x1b[0m');
  setTimeout(() => process.exit(0), 200);
} else {
  const stdin = readFileSync(0, 'utf8');
  appendFileSync(${JSON.stringify(ARGS)}, JSON.stringify({ args, stdin, cwd: process.cwd(), helm: Object.keys(process.env).filter((k) => k.startsWith('HELM_')) }) + '\\n');
  const mode = process.env.CODEX_FAKE || 'ok';
  if (mode === 'auth') { console.error('Error: Not logged in. Run \`codex login\` or set CODEX_API_KEY.'); process.exit(1); }
  out({ type: 'thread.started', thread_id: args[1] === 'resume' ? args[2] : 'th-123' });
  out({ type: 'turn.started' });
  if (mode === 'limit') {
    out({ type: 'error', message: "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), or try again in 2 hours 5 minutes." });
    out({ type: 'turn.failed', error: { message: "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), or try again in 2 hours 5 minutes." } });
    process.exit(1);
  }
  if (mode === 'fail') { out({ type: 'turn.failed', error: { message: 'stream disconnected before completion' } }); process.exit(1); }
  if (mode === 'image') { mkdirSync(home + '/generated_images/th-123', { recursive: true }); writeFileSync(home + '/generated_images/th-123/ig_1.png', 'png'); }
  out({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'Answer: ' + stdin.trim() } });
  out({ type: 'turn.completed', usage: { input_tokens: 1200, cached_input_tokens: 800, cache_write_input_tokens: 0, output_tokens: 90, reasoning_output_tokens: 30 } });
}
`,
);
chmodSync(standin, 0o755);
process.env.HELM_CODEX_PATH = standin;

const { CODEX_HOME, codexCall, gptStatus, isLimitMessage, startSignIn } = await import('./codex.ts');
const { all } = await import('./db.ts');

const calls = () => (existsSync(ARGS) ? readFileSync(ARGS, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
const rows = () => all('SELECT * FROM gpt_calls ORDER BY id');
const signOut = () => rmSync(join(CODEX_HOME, 'auth.json'), { force: true });
function signInAs(plan: string) {
  mkdirSync(CODEX_HOME, { recursive: true });
  const claims = Buffer.from(JSON.stringify({ email: 'me@example.com', 'https://api.openai.com/auth': { chatgpt_plan_type: plan } })).toString('base64url');
  writeFileSync(join(CODEX_HOME, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: null, tokens: { id_token: `x.${claims}.y` } }));
}

test('no sign-in: refused and logged without starting Codex, status says so', async () => {
  signOut();
  const r = await codexCall('probe', 'hello', { project: 'p1' });
  assert.equal(r.outcome, 'not_signed_in');
  assert.equal(calls().length, 0);
  assert.equal(rows().at(-1)!.outcome, 'not_signed_in');
  const s = await gptStatus();
  assert.equal(s.installed, true);
  assert.equal(s.signedIn, false);
  assert.equal(s.ready, false);
  assert.match(s.command, /^CODEX_HOME=\S+ \S+ login --device-auth$/);
  assert.ok(CODEX_HOME.startsWith(SCRATCH), 'Codex state lives under HELM_DATA');
});

test('a call: answer, session and tokens, logged; Helm variables not passed on', async () => {
  signInAs('plus');
  process.env.CODEX_FAKE = 'ok';
  const r = await codexCall('inspect', 'what is in it?', { project: 'p1', subject: 'prev_1', images: ['/x/a.png'] });
  assert.equal(r.outcome, 'ok');
  assert.equal(r.text, 'Answer: what is in it?');
  assert.equal(r.threadId, 'th-123');
  assert.deepEqual(r.usage, { input: 1200, cached: 800, output: 90, reasoning: 30 });
  const c = calls().at(-1);
  assert.deepEqual(c.args, ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'read-only', '--image', '/x/a.png', '-']);
  assert.equal(c.stdin, 'what is in it?');
  assert.deepEqual(c.helm, []);
  const row = rows().at(-1)!;
  assert.equal(row.kind, 'inspect');
  assert.equal(row.project_id, 'p1');
  assert.equal(row.subject_id, 'prev_1');
  assert.equal(row.outcome, 'ok');
  assert.equal(row.thread_id, 'th-123');
  assert.equal(row.input_tokens, 1200);
  assert.equal(row.output_tokens, 90);
  assert.ok(Number(row.ms) >= 0);
});

test('resume passes the session and keeps it', async () => {
  process.env.CODEX_FAKE = 'ok';
  const r = await codexCall('inspect', 'and now?', { resume: 'th-123' });
  assert.equal(r.outcome, 'ok');
  assert.deepEqual(calls().at(-1).args.slice(0, 4), ['exec', 'resume', 'th-123', '--json']);
  assert.ok(!calls().at(-1).args.includes('--sandbox'));
  assert.equal(r.threadId, 'th-123');
});

test('the usage limit is recognised as a limit, not a generic error', async () => {
  process.env.CODEX_FAKE = 'limit';
  const r = await codexCall('inspect', 'x', { project: 'p1' });
  assert.equal(r.outcome, 'limit');
  assert.match(r.error, /usage limit.*try again in 2 hours/);
  assert.equal(rows().at(-1)!.outcome, 'limit');
  process.env.CODEX_FAKE = 'fail';
  const f = await codexCall('inspect', 'x');
  assert.equal(f.outcome, 'error');
  assert.match(f.error, /stream disconnected/);
  process.env.CODEX_FAKE = 'auth';
  assert.equal((await codexCall('inspect', 'x')).outcome, 'not_signed_in');
  assert.ok(isLimitMessage("You've hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits"));
  assert.ok(!isLimitMessage('stream disconnected before completion'));
});

test('generated images are returned', async () => {
  process.env.CODEX_FAKE = 'image';
  const r = await codexCall('make_image', 'a red square');
  assert.equal(r.outcome, 'ok');
  assert.deepEqual(r.images, [join(CODEX_HOME, 'generated_images', 'th-123', 'ig_1.png')]);
});

test('status reads the plan; device-code sign-in gives the link and code, then done', async () => {
  signInAs('pro');
  const s = await gptStatus();
  assert.equal(s.signedIn, true);
  assert.equal(s.method, 'chatgpt');
  assert.equal(s.plan, 'pro');
  assert.equal(s.ready, true);
  const v = await startSignIn();
  assert.equal(v.state, 'waiting');
  assert.equal(v.url, 'https://auth.openai.com/codex/device');
  assert.equal(v.code, 'AB12-CD345');
  await new Promise((r) => setTimeout(r, 500));
  assert.equal((await gptStatus()).signIn?.state, 'done');
});
