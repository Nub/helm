import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import type { Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { codexBinary, codexEnv } from './codex.ts';
import { serveHelmTools } from './gptbuildermcp.ts';

/**
 * One GPT builder's session (Spec: GPT as a secondary model): `codex app-server` over stdio (JSON-RPC, one message per
 * line), driven like the Claude Agent SDK's query() so runtime.ts handles it the same way. Input messages become turns
 * of one Codex thread (resumed by its id, kept as agents.session_id); Codex's items come back as the SDK's message
 * shapes: agent messages as text, commands as Bash tool calls with their output, file changes as Edit, MCP calls as
 * mcp__<server>__<tool>, token usage per model call, and each turn's end as a result. Helm's tools reach Codex over MCP
 * (gptbuildermcp.ts). Codex asks before any command it does not know to be safe (approval policy "untrusted"): each ask
 * goes to `approve`, which applies Helm's permission rules (runtime.ts gptPermission). Codex's own sandbox is off:
 * Helm's rules are the gate, the same as for a Claude builder.
 */

export type GptAsk = {
  /** 'command', 'edit', 'permissions' (more access), or 'mcp' (an MCP server's question). */
  kind: 'command' | 'edit' | 'permissions' | 'mcp';
  toolName: string;
  input: Record<string, unknown>;
  reason: string;
  signal: AbortSignal;
};
export type GptAnswer = { allow: boolean; always?: boolean; message?: string };

export type GptSessionOpts = {
  agentId: string;
  cwd: string;
  /** Helm's system prompt for the agent: Codex's developer instructions. */
  instructions: string;
  /** A Codex thread to resume. */
  resume: string | null;
  /** The agent's shell environment (hostjobs.ts agentShellEnv), over Codex's own. */
  env: Record<string, string>;
  model?: string;
  effort?: string;
  /** The agent's Helm tool server (tools.ts makeHelmServer(...).instance), made per MCP session. */
  tools: () => { connect: (t: any) => Promise<void>; close: () => Promise<void> };
  approve: (ask: GptAsk) => Promise<GptAnswer>;
  /** Diagnostics (HELM_DEBUG). */
  log?: (line: string) => void;
};

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void };

/** Codex's usage-limit and rate-limit errors, by their code. */
const LIMIT_CODES = new Set(['usageLimitExceeded', 'rateLimitExceeded']);

export function gptSession(input: AsyncIterable<SDKUserMessage>, o: GptSessionOpts): Query {
  const out: SDKMessage[] = [];
  const waiters: ((r: IteratorResult<SDKMessage>) => void)[] = [];
  let ended = false;
  let failure: Error | null = null;
  const emit = (m: unknown) => {
    if (ended) return;
    const w = waiters.shift();
    if (w) w({ value: m as SDKMessage, done: false });
    else out.push(m as SDKMessage);
  };
  const finish = (err?: Error) => {
    if (ended) return;
    if (err) failure = err;
    ended = true;
    for (const w of waiters.splice(0)) {
      if (failure) (w as any)(Promise.reject(failure));
      else w({ value: undefined as never, done: true });
    }
  };

  let child: ChildProcess | null = null;
  let stopTools: (() => void) | null = null;
  let nextId = 1;
  const pending = new Map<number, Pending>();
  let threadId = '';
  let model = o.model ?? '';
  let turnId = '';
  let turnDone: ((t: any) => void) | null = null;
  const inbox: string[] = [];
  let inputDone = false;
  let wake: (() => void) | null = null;
  const aborts = new Map<string | number, AbortController>();
  let contextWindow = 0;
  let totals = { input: 0, cached: 0, output: 0 };
  let call = 0;

  const send = (msg: unknown) => {
    if (child?.stdin?.writable) child.stdin.write(`${JSON.stringify(msg)}\n`);
  };
  const request = (method: string, params: unknown): Promise<any> =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      send({ id, method, params });
    });

  function onLine(line: string) {
    if (!line.trim()) return;
    let m: any;
    try {
      m = JSON.parse(line);
    } catch {
      o.log?.(`not JSON: ${line.slice(0, 200)}`);
      return;
    }
    if (m.id !== undefined && m.method === undefined) {
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      if (m.error) p.reject(new Error(String(m.error.message ?? JSON.stringify(m.error))));
      else p.resolve(m.result);
      return;
    }
    if (m.id !== undefined && m.method) {
      void onServerRequest(m.id, m.method, m.params ?? {});
      return;
    }
    if (m.method) onNotification(m.method, m.params ?? {});
  }

  const items = new Map<string, any>();
  const toolUse = (id: string, name: string, inputObj: unknown) =>
    emit({ type: 'assistant', parent_tool_use_id: null, session_id: threadId, uuid: `${id}:use`, message: { id: `${id}:use`, role: 'assistant', content: [{ type: 'tool_use', id, name, input: inputObj }] } });
  const toolResult = (id: string, text: string, isError: boolean) =>
    emit({ type: 'user', parent_tool_use_id: null, session_id: threadId, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text, is_error: isError }] } });

  function started(item: any) {
    if (!item?.id || items.has(item.id)) return;
    const use = toolOf(item);
    if (!use) return;
    items.set(item.id, item);
    toolUse(item.id, use.name, use.input);
  }

  function onNotification(method: string, p: any) {
    if (method === 'item/started') started(p.item);
    else if (method === 'item/completed') {
      const item = p.item ?? {};
      if (item.type === 'agentMessage' && typeof item.text === 'string') {
        lastText = item.text;
        if (item.text.trim()) emit({ type: 'assistant', parent_tool_use_id: null, session_id: threadId, uuid: `${item.id}:text`, message: { id: `${item.id}:text`, role: 'assistant', content: [{ type: 'text', text: item.text }] } });
        return;
      }
      if (!toolOf(item)) return;
      started(item);
      const r = resultOf(item);
      toolResult(item.id, r.text, r.error);
    } else if (method === 'thread/tokenUsage/updated') {
      const u = p.tokenUsage ?? {};
      if (u.modelContextWindow) contextWindow = Number(u.modelContextWindow);
      const last = u.last ?? {};
      const t = u.total ?? {};
      totals = { input: Number(t.inputTokens ?? 0), cached: Number(t.cachedInputTokens ?? 0), output: Number(t.outputTokens ?? 0) };
      const cached = Number(last.cachedInputTokens ?? 0);
      const usage = { input_tokens: Math.max(0, Number(last.inputTokens ?? 0) - cached), cache_read_input_tokens: cached, cache_creation_input_tokens: 0, output_tokens: Number(last.outputTokens ?? 0) };
      const id = `${p.turnId ?? turnId}:call${++call}`;
      emit({ type: 'assistant', parent_tool_use_id: null, session_id: threadId, uuid: id, message: { id, role: 'assistant', model, content: [], usage } });
    } else if (method === 'turn/completed') {
      if (turnDone && (!turnId || p.turn?.id === turnId)) turnDone(p.turn ?? {});
    } else if (method === 'error' && p.willRetry === false && turnDone) {
      // The turn ends with turn/completed carrying the error; nothing more to do here.
    }
  }

  let lastText = '';

  async function onServerRequest(id: string | number, method: string, p: any) {
    const ac = new AbortController();
    aborts.set(id, ac);
    try {
      if (method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval') {
        const command = String(p.command ?? (Array.isArray(p.command) ? p.command.join(' ') : '') ?? '');
        const a = await o.approve({ kind: 'command', toolName: 'Bash', input: { command, description: String(p.reason ?? ''), ...(p.cwd ? { cwd: p.cwd } : {}) }, reason: String(p.reason ?? ''), signal: ac.signal });
        send({ id, result: { decision: a.allow ? (a.always ? 'acceptForSession' : 'accept') : 'decline' } });
      } else if (method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval') {
        const item = items.get(p.itemId);
        const files = (item?.changes ?? []).map((c: any) => String(c.path));
        const a = await o.approve({ kind: 'edit', toolName: 'Edit', input: { file_path: files[0] ?? String(p.grantRoot ?? ''), files, ...(p.grantRoot ? { grant_root: p.grantRoot } : {}) }, reason: String(p.reason ?? ''), signal: ac.signal });
        send({ id, result: { decision: a.allow ? (a.always ? 'acceptForSession' : 'accept') : 'decline' } });
      } else if (method === 'item/permissions/requestApproval') {
        const a = await o.approve({ kind: 'permissions', toolName: 'Permissions', input: { permissions: p.permissions ?? {}, cwd: p.cwd ?? '' }, reason: String(p.reason ?? ''), signal: ac.signal });
        send({ id, result: { permissions: a.allow ? (p.permissions ?? {}) : {}, scope: a.always ? 'session' : 'turn' } });
      } else if (method === 'mcpServer/elicitation/request') {
        // Helm's own server never asks; another server's question is declined (a builder cannot answer forms).
        send({ id, result: { action: 'decline', content: null, _meta: null } });
      } else if (method === 'item/tool/requestUserInput') {
        send({ id, result: { answers: {} } });
      } else {
        send({ id, error: { code: -32601, message: `Helm does not handle ${method}` } });
      }
    } catch (e) {
      send({ id, error: { code: -32000, message: String((e as Error)?.message ?? e) } });
    } finally {
      aborts.delete(id);
    }
  }

  async function readInput() {
    try {
      for await (const m of input) {
        const c = (m as any).message?.content;
        inbox.push(typeof c === 'string' ? c : Array.isArray(c) ? c.map((b: any) => (b?.type === 'text' ? b.text : '')).join('\n') : String(c ?? ''));
        wake?.();
      }
    } finally {
      inputDone = true;
      wake?.();
    }
  }

  async function nextInput(): Promise<string | null> {
    for (;;) {
      if (inbox.length) return inbox.shift()!;
      if (inputDone || ended) return null;
      await new Promise<void>((r) => (wake = r));
      wake = null;
    }
  }

  async function main() {
    const bin = codexBinary();
    if (!bin) throw new Error('Codex is not installed.');
    const served = await serveHelmTools(o.agentId, o.tools);
    stopTools = served.stop;
    const args = ['app-server', '-c', `mcp_servers.helm.url=${JSON.stringify(served.url)}`, '-c', 'mcp_servers.helm.tool_timeout_sec=3600', '-c', 'mcp_servers.helm.startup_timeout_sec=30'];
    const env = { ...codexEnv(bin.pathDirs), ...o.env };
    child = spawn(bin.path, args, { cwd: o.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '';
    child.stdout!.on('data', (b: Buffer) => {
      buf += b.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        onLine(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    });
    let stderr = '';
    child.stderr!.on('data', (b: Buffer) => {
      const s = b.toString('utf8');
      o.log?.(s);
      if (stderr.length < 20_000) stderr += s;
    });
    child.stdin!.on('error', () => {});
    const exited = new Promise<number | null>((resolve) => {
      child!.on('error', (e) => {
        stderr += `\n${e.message}`;
        resolve(null);
      });
      child!.on('close', (code) => resolve(code));
    });
    void exited.then((code) => {
      const err = new Error(`Codex stopped (exit ${code ?? 'signal'}). ${stderr.trim().split('\n').pop() ?? ''}`.trim());
      for (const p of pending.values()) p.reject(err);
      pending.clear();
      turnDone?.({ status: 'failed', error: { message: err.message, codexErrorInfo: null }, exited: true });
    });

    await request('initialize', { clientInfo: { name: 'helm', title: 'Helm', version: '0.1.0' }, capabilities: null });
    send({ method: 'initialized' });
    const common = { cwd: o.cwd, approvalPolicy: 'untrusted', sandbox: 'danger-full-access', developerInstructions: o.instructions, ...(o.model ? { model: o.model } : {}) };
    let started: any = null;
    if (o.resume) {
      try {
        started = await request('thread/resume', { threadId: o.resume, ...common });
      } catch (e) {
        o.log?.(`resume failed: ${(e as Error).message}`);
      }
    }
    started ??= await request('thread/start', common);
    threadId = String(started?.thread?.id ?? '');
    model = String(started?.model ?? model);
    emit({ type: 'system', subtype: 'init', session_id: threadId, model, cwd: o.cwd, tools: [], mcp_servers: [], permissionMode: 'default', slash_commands: [], apiKeySource: 'none', claude_code_version: 'codex', output_style: 'default', skills: [], plugins: [], uuid: `${threadId}:init` });

    void readInput();
    for (;;) {
      const text = await nextInput();
      if (text == null) break;
      const t0 = Date.now();
      lastText = '';
      const done = new Promise<any>((r) => (turnDone = r));
      try {
        const res = await request('turn/start', { threadId, input: [{ type: 'text', text, text_elements: [] }], ...(o.effort ? { effort: o.effort } : {}) });
        turnId = String(res?.turn?.id ?? '');
      } catch (e) {
        turnDone?.({ status: 'failed', error: { message: (e as Error).message, codexErrorInfo: null } });
      }
      const turn = await done;
      turnDone = null;
      turnId = '';
      emit(resultOf_(turn, Date.now() - t0));
      if (turn.exited) throw new Error(String(turn.error?.message ?? 'Codex stopped.'));
    }
  }

  function resultOf_(turn: any, ms: number) {
    const status = String(turn.status ?? 'completed');
    const err = turn.error ?? null;
    const code = typeof err?.codexErrorInfo === 'string' ? err.codexErrorInfo : err?.codexErrorInfo ? Object.keys(err.codexErrorInfo)[0] : '';
    const ok = status === 'completed' && !err;
    const limit = LIMIT_CODES.has(code);
    const errors = err ? [`${limit ? 'GPT usage limit: ' : ''}${String(err.message ?? 'The turn failed.')}`] : status === 'interrupted' ? ['Interrupted'] : [];
    const modelUsage = { [model || 'gpt']: { inputTokens: Math.max(0, totals.input - totals.cached), outputTokens: totals.output, cacheReadInputTokens: totals.cached, cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: 0, contextWindow, maxOutputTokens: 0 } };
    return {
      type: 'result',
      subtype: ok ? 'success' : 'error_during_execution',
      is_error: !ok,
      result: ok ? lastText : undefined,
      errors,
      duration_ms: Number(turn.durationMs ?? ms),
      duration_api_ms: 0,
      num_turns: 1,
      total_cost_usd: 0,
      usage: { input_tokens: 0, output_tokens: 0 },
      modelUsage,
      permission_denials: [],
      session_id: threadId,
      uuid: `${turn.id ?? Date.now()}:result`,
      // Read by runtime.ts: GPT's plan is out of usage.
      gpt_limit: limit ? String(err?.message ?? '') : undefined,
    };
  }

  const close = () => {
    for (const ac of aborts.values()) ac.abort();
    if (child && child.exitCode === null) {
      child.stdin?.end();
      child.kill('SIGTERM');
      const c = child;
      setTimeout(() => c.exitCode === null && c.kill('SIGKILL'), 3000).unref?.();
    }
    stopTools?.();
    stopTools = null;
  };

  const running = main().then(
    () => {
      close();
      finish();
    },
    (e) => {
      close();
      finish(e instanceof Error ? e : new Error(String(e)));
    },
  );
  void running;

  const q = {
    [Symbol.asyncIterator]() {
      return this;
    },
    next(): Promise<IteratorResult<SDKMessage>> {
      if (out.length) return Promise.resolve({ value: out.shift()!, done: false });
      if (ended) return failure ? Promise.reject(failure) : Promise.resolve({ value: undefined as never, done: true });
      return new Promise((resolve, reject) =>
        waiters.push((r: any) => {
          if (r && typeof r.then === 'function') r.then(resolve, reject);
          else resolve(r);
        }),
      );
    },
    async return() {
      close();
      finish();
      return { value: undefined as never, done: true as const };
    },
    async interrupt() {
      for (const ac of aborts.values()) ac.abort();
      if (threadId && turnId) await request('turn/interrupt', { threadId, turnId }).catch(() => {});
    },
    close() {
      close();
      finish();
    },
    async setModel() {},
    async applyFlagSettings() {},
    async mcpServerStatus() {
      return [];
    },
  };
  return q as unknown as Query;
}

/** The tool call Helm shows for a Codex item, or null for items that are not tool calls. */
function toolOf(item: any): { name: string; input: Record<string, unknown> } | null {
  switch (item?.type) {
    case 'commandExecution':
      return { name: 'Bash', input: { command: String(item.command ?? ''), ...(item.cwd ? { cwd: item.cwd } : {}) } };
    case 'fileChange': {
      const files = (item.changes ?? []).map((c: any) => String(c.path));
      return { name: 'Edit', input: { file_path: files[0] ?? '', files, kinds: (item.changes ?? []).map((c: any) => (typeof c.kind === 'string' ? c.kind : c.kind?.type ?? '')) } };
    }
    case 'mcpToolCall':
      return { name: `mcp__${item.server}__${item.tool}`, input: (item.arguments && typeof item.arguments === 'object' ? item.arguments : { arguments: item.arguments }) as Record<string, unknown> };
    case 'webSearch':
      return { name: 'WebSearch', input: { query: String(item.query ?? '') } };
    case 'imageView':
      return { name: 'Read', input: { file_path: String(item.path ?? '') } };
    default:
      return null;
  }
}

function resultOf(item: any): { text: string; error: boolean } {
  switch (item.type) {
    case 'commandExecution': {
      const outText = String(item.aggregatedOutput ?? '');
      const declined = item.status === 'declined';
      return { text: declined ? 'The command was not allowed.' : `${outText}${item.exitCode != null && item.exitCode !== 0 ? `\n(exit ${item.exitCode})` : ''}`, error: declined || item.status === 'failed' || (item.exitCode != null && item.exitCode !== 0) };
    }
    case 'fileChange':
      return { text: `${item.status ?? ''}: ${(item.changes ?? []).map((c: any) => c.path).join(', ')}`, error: item.status === 'failed' || item.status === 'declined' };
    case 'mcpToolCall': {
      if (item.error) return { text: String(item.error.message ?? 'The tool failed.'), error: true };
      const content = item.result?.content ?? [];
      const text = Array.isArray(content) ? content.map((c: any) => (c?.type === 'text' ? c.text : `[${c?.type ?? 'content'}]`)).join('\n') : JSON.stringify(item.result ?? '');
      return { text, error: false };
    }
    default:
      return { text: item.type ?? '', error: false };
  }
}
