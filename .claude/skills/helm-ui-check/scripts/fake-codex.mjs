#!/usr/bin/env node
// A scripted stand-in for `codex app-server` (server/gptbuildersession.ts), so GPT builders run on a scratch server at
// no cost: `scratch.mjs start --codex fake` points HELM_CODEX_PATH here and signs the scratch Codex in. It speaks the
// app-server's JSON-RPC over stdio and calls Helm's tools for real over the MCP URL Helm passes (-c mcp_servers.helm.url).
//
// A builder's brief (its first turn): it sets a worklist, runs `git status` (a command Helm decides on by the project's
// permission rules), ticks Done when, posts a markdown preview, notes a discovery and finishes with complete_task.
// A turn containing LIMIT ends with GPT's usage limit; anything else gets "Noted.". Its log is FAKE_CODEX_LOG, or
// <HELM_DATA>/../fake/codex-log.txt.
import { appendFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
// Setup › GPT asks `codex login status`: signed in with a ChatGPT plan. Other commands than app-server are not played.
if (args[0] === 'login' && args[1] === 'status') {
  process.stdout.write('Logged in using ChatGPT\n');
  process.exit(0);
}
if (args[0] !== 'app-server') {
  process.stderr.write(`fake-codex plays only app-server and login status, not: ${args.join(' ')}\n`);
  process.exit(1);
}
const urlArg = args.find((a) => a.startsWith('mcp_servers.helm.url='));
const mcpUrl = urlArg ? JSON.parse(urlArg.slice('mcp_servers.helm.url='.length)) : '';
const logFile = process.env.FAKE_CODEX_LOG || join(dirname(process.env.CODEX_HOME || '/tmp/x'), '..', 'fake', 'codex-log.txt');
mkdirSync(dirname(logFile), { recursive: true });
const log = (what, o = {}) => appendFileSync(logFile, `${new Date().toISOString()} ${what} ${JSON.stringify(o)}\n`);
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
// The MCP client from the Helm checkout this runs beside (HELM_REPO, or the folder four levels up).
const repo = process.env.HELM_REPO || join(dirname(new URL(import.meta.url).pathname), '..', '..', '..', '..');
const req = createRequire(join(repo, 'package.json'));
const sdkDir = dirname(dirname(dirname(req.resolve('@modelcontextprotocol/sdk/client/index.js'))));
const esm = (p) => pathToFileURL(join(sdkDir, 'esm', p)).href;
let n = 1000;
const waiting = new Map();
const ask = (method, params) => new Promise((r) => { const id = n++; waiting.set(id, r); out({ id, method, params }); });
const thread = `th_fake_${process.pid}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms * Number(process.env.FAKE_SPEED ?? 1)));
let total = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 };

async function turn(id, text) {
  const turnId = `turn_${n++}`;
  out({ id, result: { turn: { id: turnId, items: [], status: 'inProgress', error: null } } });
  const ev = (method, params) => out({ method, params: { threadId: thread, turnId, ...params } });
  const usage = () => {
    const last = { inputTokens: 18000, cachedInputTokens: 12000, outputTokens: 900, reasoningOutputTokens: 300, totalTokens: 18900 };
    total = { inputTokens: total.inputTokens + 18000, cachedInputTokens: total.cachedInputTokens + 12000, outputTokens: total.outputTokens + 900, reasoningOutputTokens: total.reasoningOutputTokens + 300, totalTokens: total.totalTokens + 18900 };
    ev('thread/tokenUsage/updated', { tokenUsage: { total, last, modelContextWindow: 272000 } });
  };
  const say = (t) => ev('item/completed', { item: { type: 'agentMessage', id: `m${n++}`, text: t } });
  const done = (status = 'completed', error = null) => ev('turn/completed', { turn: { id: turnId, items: [], status, error, durationMs: 1 } });
  usage();
  log('turn', { text: text.slice(0, 120) });
  if (/LIMIT/.test(text)) return done('failed', { message: "You've hit your usage limit. Try again in 2 hours.", codexErrorInfo: 'usageLimitExceeded', additionalDetails: null });
  if (!/----- worker brief -----/.test(text)) {
    say('Noted.');
    return done();
  }
  const { Client } = await import(esm('client/index.js'));
  const { StreamableHTTPClientTransport } = await import(esm('client/streamableHttp.js'));
  const c = new Client({ name: 'fake-codex', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(mcpUrl)));
  const call = async (name, a) => {
    const iid = `mcp${n++}`;
    const item = { type: 'mcpToolCall', id: iid, server: 'helm', tool: name, arguments: a, status: 'inProgress', result: null, error: null };
    ev('item/started', { item });
    const r = await c.callTool({ name, arguments: a });
    const t = r.content?.[0]?.text ?? '';
    log('tool', { name, text: t.slice(0, 200) });
    ev('item/completed', { item: { ...item, status: 'completed', result: { content: r.content } } });
    usage();
    await sleep(1500);
    return t;
  };
  const doneWhen = ((/## Done when\n([\s\S]*?)(\n\n|$)/.exec(text)?.[1] ?? '').split('\n').filter((l) => /^\s*\d+\./.test(l))).length;
  await call('worklist_set', { items: [{ text: 'Read the brief', state: 'done' }, { text: 'Check the worktree', state: 'doing' }, { text: 'Post the result', state: 'todo' }] });
  // A command Codex does not know to be safe: Helm decides by the project's rules.
  const cid = `cmd${n++}`;
  const decision = (await ask('item/commandExecution/requestApproval', { threadId: thread, turnId, itemId: cid, command: 'git status --short', cwd: process.cwd(), reason: null })).decision;
  log('approval', { decision });
  const ran = decision === 'accept' || decision === 'acceptForSession';
  const cmd = { type: 'commandExecution', id: cid, command: 'git status --short', cwd: process.cwd(), status: ran ? 'completed' : 'declined', aggregatedOutput: ran ? '' : null, exitCode: ran ? 0 : null, commandActions: [] };
  ev('item/started', { item: { ...cmd, status: 'inProgress' } });
  await sleep(800);
  ev('item/completed', { item: cmd });
  await call('worklist_set', { items: [{ text: 'Read the brief', state: 'done' }, { text: 'Check the worktree', state: 'done' }, { text: 'Post the result', state: 'doing' }] });
  await call('post_preview', { title: 'Built on GPT', kind: 'markdown', content: '**Built by a GPT builder** through Codex: same brief, Helm tools over MCP, same permission rules.' });
  await call('note_discovery', { kind: 'finding', text: 'The GPT stand-in reached Helm\'s tools over MCP.' });
  if (doneWhen) await call('report_status', { status: 'Done when met', done_when: Array.from({ length: doneWhen }, (_, i) => i + 1) });
  await call('worklist_set', { items: [{ text: 'Read the brief', state: 'done' }, { text: 'Check the worktree', state: 'done' }, { text: 'Post the result', state: 'done' }] });
  const r = await call('complete_task', { summary: 'Built by the GPT stand-in: worklist, a command through the permission rules, a preview, complete_task.', check_not_run: 'The GPT stand-in runs no check.', nothing_learned: true });
  await c.close();
  say(/refus|missing|not yet|before/i.test(r) ? `complete_task said: ${r.slice(0, 300)}` : 'Done: the task is built on GPT.');
  done();
}

createInterface({ input: process.stdin }).on('line', (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.id !== undefined && !m.method) { const r = waiting.get(m.id); waiting.delete(m.id); r?.(m.result ?? {}); return; }
  if (m.method === 'initialize') return out({ id: m.id, result: { userAgent: 'fake-codex' } });
  if (m.method === 'initialized') return;
  if (m.method === 'thread/start' || m.method === 'thread/resume') {
    log(m.method, { cwd: m.params?.cwd, approvalPolicy: m.params?.approvalPolicy });
    return out({ id: m.id, result: { thread: { id: m.params?.threadId ?? thread }, model: 'gpt-fake' } });
  }
  if (m.method === 'turn/start') return void turn(m.id, (m.params?.input ?? []).map((i) => i.text ?? '').join('\n')).catch((e) => log('error', { message: String(e?.stack ?? e) }));
  if (m.method === 'turn/interrupt') return out({ id: m.id, result: {} });
  out({ id: m.id, error: { code: -32601, message: `fake-codex has no ${m.method}` } });
});
