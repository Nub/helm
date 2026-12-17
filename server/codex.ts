import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, dirname, join } from 'node:path';
import { DATA_DIR } from './config.ts';
import { get, now, run } from './db.ts';

/**
 * GPT as a secondary model (Spec: GPT as a secondary model): the one call path to OpenAI's Codex CLI, which runs on the
 * user's ChatGPT plan once signed in. The CLI comes from npm (@openai/codex and its per-platform package with a static
 * binary); HELM_CODEX_PATH points elsewhere (tests use a stand-in). Everything Codex keeps (the sign-in in auth.json,
 * sessions, generated images) is in CODEX_HOME under HELM_DATA, never next to the code. Without a sign-in nothing
 * calls it: codexCall returns 'not_signed_in' without starting the CLI.
 *
 * What Codex 0.177 can do here (checked against the binary): images in (`exec -i FILE`), images out (the stable
 * image_generation tool saves to CODEX_HOME/generated_images, returned in GptResult.images), MCP servers (config.toml
 * `mcp_servers`, `codex mcp add`), a non-interactive run with a session to resume (`exec --json` gives thread_id,
 * `exec resume <id>`), and usage: tokens per turn in `turn.completed`; the plan's limit windows only through
 * `codex app-server` (account/rateLimits/read), not exec.
 */

export const CODEX_HOME = join(DATA_DIR, 'codex');
const TRIPLES: Record<string, string> = { 'linux-x64': 'x86_64-unknown-linux-musl', 'linux-arm64': 'aarch64-unknown-linux-musl', 'darwin-x64': 'x86_64-apple-darwin', 'darwin-arm64': 'aarch64-apple-darwin' };

/** The Codex binary and the folders it wants on PATH (its bundled rg), or null when it is not installed. */
export function codexBinary(): { path: string; pathDirs: string[] } | null {
  const override = (process.env.HELM_CODEX_PATH ?? '').trim();
  if (override) return existsSync(override) ? { path: override, pathDirs: [] } : null;
  const plat = `${process.platform}-${process.arch}`;
  const triple = TRIPLES[plat];
  if (!triple) return null;
  try {
    const req = createRequire(import.meta.url);
    const main = req.resolve('@openai/codex/package.json');
    const root = join(dirname(createRequire(main).resolve(`@openai/codex-${plat}/package.json`)), 'vendor', triple);
    const bin = join(root, 'bin', 'codex');
    if (!existsSync(bin)) return null;
    const extra = join(root, 'codex-path');
    return { path: bin, pathDirs: existsSync(extra) ? [extra] : [] };
  } catch {
    return null;
  }
}

/** Codex's environment: Helm's own variables left out (the passphrase, data and live-update folders), CODEX_HOME set. */
export function codexEnv(pathDirs: string[]): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith('HELM_')) env[k] = v;
  env.CODEX_HOME = CODEX_HOME;
  if (pathDirs.length) env.PATH = [...pathDirs, env.PATH ?? ''].filter(Boolean).join(delimiter);
  mkdirSync(CODEX_HOME, { recursive: true });
  return env;
}

const ANSI = /\x1b\[[0-9;]*m/g;

// ---- Sign-in -------------------------------------------------------------------------------------------------------

export type GptSignIn = { state: 'starting' | 'waiting' | 'done' | 'failed'; url: string; code: string; expiresAt: number; error: string };
export type GptStatus = {
  installed: boolean;
  /** Signed in at all (`codex login status`). */
  signedIn: boolean;
  /** How: 'chatgpt' is the plan Helm uses; anything else (an API key) does not count as ready. */
  method: 'chatgpt' | 'api_key' | 'other' | null;
  plan: string | null;
  email: string | null;
  /** Signed in with a ChatGPT plan: GPT may be called. */
  ready: boolean;
  signIn: GptSignIn | null;
  /** The same sign-in from a shell on Helm's machine, when the dashboard way is not possible. */
  command: string;
};

/** The plan and email in auth.json's id_token (a JWT; read, not verified: it only labels Setup). */
function authClaims(): { plan: string | null; email: string | null; apiKey: boolean } {
  try {
    const auth = JSON.parse(readFileSync(join(CODEX_HOME, 'auth.json'), 'utf8')) as { OPENAI_API_KEY?: string | null; tokens?: { id_token?: string } };
    const tok = auth.tokens?.id_token;
    const claims = tok ? (JSON.parse(Buffer.from(tok.split('.')[1] ?? '', 'base64url').toString('utf8')) as Record<string, any>) : {};
    const a = claims['https://api.openai.com/auth'] ?? {};
    return { plan: typeof a.chatgpt_plan_type === 'string' ? a.chatgpt_plan_type : null, email: typeof claims.email === 'string' ? claims.email : null, apiKey: !!auth.OPENAI_API_KEY };
  } catch {
    return { plan: null, email: null, apiKey: false };
  }
}

let cached: { at: number; status: Omit<GptStatus, 'signIn'> } | null = null;
let signIn: { child: ChildProcess | null; view: GptSignIn } | null = null;

function shellCommand(bin: string): string {
  return `CODEX_HOME=${CODEX_HOME} ${bin} login --device-auth`;
}

/** Whether Codex is signed in, how and on which plan. Cached for 30 s; a finished sign-in clears it. */
export async function gptStatus(): Promise<GptStatus> {
  const bin = codexBinary();
  const view = signIn?.view ?? null;
  if (cached && Date.now() - cached.at < 30_000) return { ...cached.status, signIn: view };
  const base = { installed: !!bin, signedIn: false, method: null, plan: null, email: null, ready: false, command: bin ? shellCommand(bin.path) : '' };
  if (!bin || !existsSync(join(CODEX_HOME, 'auth.json'))) {
    cached = { at: Date.now(), status: base };
    return { ...base, signIn: view };
  }
  const out = await new Promise<{ ok: boolean; text: string }>((resolve) => {
    execFile(bin.path, ['login', 'status'], { env: codexEnv(bin.pathDirs), timeout: 15_000 }, (err, stdout, stderr) =>
      resolve({ ok: !err, text: `${stdout}\n${stderr}`.replace(ANSI, '') }),
    );
  });
  const claims = authClaims();
  const chatgpt = /Logged in using ChatGPT/i.test(out.text);
  const method: GptStatus['method'] = !out.ok ? null : chatgpt ? 'chatgpt' : claims.apiKey || /API key/i.test(out.text) ? 'api_key' : 'other';
  const status = { ...base, signedIn: out.ok, method, plan: chatgpt ? claims.plan : null, email: chatgpt ? claims.email : null, ready: out.ok && chatgpt };
  cached = { at: Date.now(), status };
  return { ...status, signIn: view };
}

/**
 * Starts the device-code sign-in (`codex login --device-auth`) and resolves once Codex has printed the link and the
 * one-time code, which the user opens and types on any device. The process keeps waiting for them (the code lasts 15
 * minutes); its end marks the sign-in done or failed. One at a time: a sign-in still waiting is returned again.
 */
export function startSignIn(): Promise<GptSignIn> {
  if (signIn && (signIn.view.state === 'starting' || (signIn.view.state === 'waiting' && signIn.view.expiresAt > now()))) return Promise.resolve(signIn.view);
  const bin = codexBinary();
  const view: GptSignIn = { state: 'starting', url: '', code: '', expiresAt: now() + 15 * 60_000, error: '' };
  if (!bin) return Promise.resolve({ ...view, state: 'failed', error: 'Codex is not installed.' });
  const child = spawn(bin.path, ['login', '--device-auth'], { env: codexEnv(bin.pathDirs), stdio: ['ignore', 'pipe', 'pipe'] });
  const mine = { child: child as ChildProcess | null, view };
  signIn = mine;
  let text = '';
  return new Promise((resolve) => {
    let settled = false;
    const settle = () => {
      if (!settled) {
        settled = true;
        resolve(view);
      }
    };
    const onData = (b: Buffer) => {
      text += b.toString('utf8').replace(ANSI, '');
      const url = /https:\/\/\S+/.exec(text)?.[0];
      const code = /\b[A-Z0-9]{4}-[A-Z0-9]{4,6}\b/.exec(text)?.[0];
      if (url && code && view.state === 'starting') {
        Object.assign(view, { state: 'waiting', url, code });
        settle();
      }
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    const kill = setTimeout(() => child.kill('SIGTERM'), 16 * 60_000);
    kill.unref?.();
    const end = (ok: boolean, err: string) => {
      clearTimeout(kill);
      mine.child = null;
      cached = null;
      if (view.state === 'done' || view.state === 'failed') return;
      view.state = ok ? 'done' : 'failed';
      if (!ok) view.error = err || lastLine(text) || 'The sign-in ended without completing.';
      settle();
    };
    child.on('error', (e) => end(false, e.message));
    child.on('exit', (code) => end(code === 0, ''));
    setTimeout(() => {
      if (view.state === 'starting') {
        child.kill('SIGTERM');
        end(false, lastLine(text) || 'Codex did not print a sign-in code.');
      }
    }, 30_000).unref?.();
  });
}

/** Stops a sign-in that is still waiting. */
export function cancelSignIn() {
  signIn?.child?.kill('SIGTERM');
  signIn = null;
}

const lastLine = (s: string) => s.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('WARNING')).pop() ?? '';

// ---- Calls ---------------------------------------------------------------------------------------------------------

export type GptOutcome = 'ok' | 'limit' | 'not_signed_in' | 'timeout' | 'error';
export type GptUsage = { input: number; cached: number; output: number; reasoning: number };
export type GptCallOpts = {
  /** The project it is for, and what it is about, for the log. */
  project?: string;
  subject?: string;
  /** Image files to attach (`-i`). */
  images?: string[];
  /** Working folder (default CODEX_HOME). */
  cwd?: string;
  /** Continue this session (a GptResult.threadId) instead of starting one. */
  resume?: string;
  model?: string;
  /** New sessions only; resumed ones keep theirs. Default read-only. */
  sandbox?: 'read-only' | 'workspace-write';
  timeoutMs?: number;
};
export type GptResult = {
  outcome: GptOutcome;
  /** The last agent message. */
  text: string;
  /** The session, to resume. */
  threadId: string;
  usage: GptUsage | null;
  /** Files Codex generated during the call (CODEX_HOME/generated_images, by modification time). */
  images: string[];
  /** Why, when outcome is not 'ok'; for 'limit', Codex's own message (it says when the limit resets). */
  error: string;
  ms: number;
  /** The gpt_calls row. */
  id: number | null;
};

/** Codex's messages for the plan's usage limit (and the API's 429), as opposed to other failures. */
export function isLimitMessage(s: string): boolean {
  return /usage limit|usage_limit_reached|rate limit|rate_limit_exceeded|too many requests|\b429\b|out of credits|quota/i.test(s);
}
const isAuthMessage = (s: string) => /not logged in|codex login|unauthori[sz]ed|\b401\b|sign-in (?:expired|changed)|refresh token/i.test(s);

/** Ready to call: Codex installed and an auth.json present. Cheap; gptStatus says whether it is a ChatGPT plan. */
export function gptAvailable(): boolean {
  return !!codexBinary() && existsSync(join(CODEX_HOME, 'auth.json'));
}

/**
 * One GPT call: `codex exec --json` (or `exec resume`) with the prompt on stdin. Never throws. Every call, the ones
 * refused for want of a sign-in included, is a row in gpt_calls with its kind, outcome, tokens and duration.
 */
export async function codexCall(kind: string, prompt: string, opts: GptCallOpts = {}): Promise<GptResult> {
  const t0 = Date.now();
  const res: GptResult = { outcome: 'error', text: '', threadId: opts.resume ?? '', usage: null, images: [], error: '', ms: 0, id: null };
  const bin = codexBinary();
  if (!bin || !existsSync(join(CODEX_HOME, 'auth.json'))) {
    res.outcome = 'not_signed_in';
    res.error = bin ? 'GPT is not signed in.' : 'Codex is not installed.';
    return log(kind, opts, res, t0);
  }
  const args = ['exec'];
  if (opts.resume) args.push('resume', opts.resume);
  args.push('--json', '--skip-git-repo-check');
  if (!opts.resume) args.push('--sandbox', opts.sandbox ?? 'read-only');
  if (opts.model) args.push('--model', opts.model);
  for (const img of opts.images ?? []) args.push('--image', img);
  args.push('-');
  const cwd = opts.cwd ?? CODEX_HOME;
  const env = codexEnv(bin.pathDirs);
  const started = Date.now() - 1000;
  const errors: string[] = [];
  let stderr = '';
  const done = await new Promise<{ code: number | null; timedOut: boolean; spawnError: string }>((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(bin.path, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ code: null, timedOut: false, spawnError: (e as Error).message });
      return;
    }
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 5000).unref?.();
    }, opts.timeoutMs ?? 10 * 60_000);
    let buf = '';
    child.stdout!.on('data', (b: Buffer) => {
      buf += b.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        onEvent(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    });
    child.stderr!.on('data', (b: Buffer) => {
      if (stderr.length < 20_000) stderr += b.toString('utf8');
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: null, timedOut, spawnError: e.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (buf.trim()) onEvent(buf);
      resolve({ code, timedOut, spawnError: '' });
    });
    child.stdin!.on('error', () => {});
    child.stdin!.end(prompt);
  });
  function onEvent(line: string) {
    let e: any;
    try {
      e = JSON.parse(line);
    } catch {
      return;
    }
    if (e?.type === 'thread.started' && typeof e.thread_id === 'string') res.threadId = e.thread_id;
    else if (e?.type === 'turn.completed' && e.usage) {
      const u = e.usage;
      const n = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
      const prev = res.usage ?? { input: 0, cached: 0, output: 0, reasoning: 0 };
      res.usage = { input: prev.input + n(u.input_tokens), cached: prev.cached + n(u.cached_input_tokens), output: prev.output + n(u.output_tokens), reasoning: prev.reasoning + n(u.reasoning_output_tokens) };
    } else if (e?.type === 'turn.failed') errors.push(String(e.error?.message ?? 'The turn failed.'));
    else if (e?.type === 'error') errors.push(String(e.message ?? 'Codex reported an error.'));
    else if (e?.type === 'item.completed' && e.item?.type === 'agent_message' && typeof e.item.text === 'string') res.text = e.item.text;
    else if (e?.type === 'item.completed' && e.item?.type === 'error' && typeof e.item.message === 'string') errors.push(e.item.message);
  }
  const errText = [...errors, lastLine(stderr.replace(ANSI, ''))].filter(Boolean).join('\n');
  if (done.spawnError) Object.assign(res, { outcome: 'error', error: done.spawnError });
  else if (done.timedOut) Object.assign(res, { outcome: 'timeout', error: `No answer within ${Math.round((opts.timeoutMs ?? 600_000) / 1000)} s.` });
  else if (isLimitMessage(errText)) Object.assign(res, { outcome: 'limit', error: errors.find(isLimitMessage) ?? errText });
  else if (done.code !== 0 || errors.length) {
    if (isAuthMessage(errText)) cached = null;
    Object.assign(res, { outcome: isAuthMessage(errText) ? 'not_signed_in' : 'error', error: errText || `Codex exited with ${done.code}.` });
  } else res.outcome = 'ok';
  res.images = newImages(started);
  return log(kind, opts, res, t0);
}

function newImages(since: number): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const n of names) {
      const p = join(dir, n);
      try {
        const st = statSync(p);
        if (st.isDirectory() && depth < 4) walk(p, depth + 1);
        else if (st.isFile() && st.mtimeMs >= since) out.push(p);
      } catch {}
    }
  };
  walk(join(CODEX_HOME, 'generated_images'), 0);
  return out.sort();
}

function log(kind: string, opts: GptCallOpts, res: GptResult, t0: number): GptResult {
  res.ms = Date.now() - t0;
  try {
    const u = res.usage ?? { input: 0, cached: 0, output: 0, reasoning: 0 };
    const r = run(
      'INSERT INTO gpt_calls (kind, project_id, subject_id, outcome, thread_id, input_tokens, cached_input_tokens, output_tokens, reasoning_tokens, ms, error, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
      kind, opts.project ?? '', opts.subject ?? '', res.outcome, res.threadId, u.input, u.cached, u.output, u.reasoning, res.ms, res.error.slice(0, 500), now(),
    );
    res.id = Number(r.lastInsertRowid);
  } catch {}
  return res;
}

/** GPT calls made for a task (gpt_calls whose subject is the task, as the media tools log them) and their tokens, apart from Claude's. */
export function gptTaskUsage(taskId: string): { calls: number; tokens: number } {
  const r = get('SELECT COUNT(*) AS n, COALESCE(SUM(input_tokens + output_tokens), 0) AS tokens FROM gpt_calls WHERE subject_id = ?', taskId);
  return { calls: Number(r?.n ?? 0), tokens: Number(r?.tokens ?? 0) };
}
