import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';

/**
 * Helm's tools for a GPT builder (gptbuildersession.ts). Claude gets them in-process; Codex reaches MCP servers over
 * stdio or HTTP, so the runner serves each GPT agent's own tool server (the same one Claude gets, tools.ts
 * makeHelmServer) at http://127.0.0.1:<port>/mcp/<token>, on loopback only. The token is random per process and
 * names the agent: a call can only ever act as the agent whose URL it used, and a closed agent's URL stops working.
 */

type Make = () => { connect: (t: StreamableHTTPServerTransport) => Promise<void>; close: () => Promise<void> };
type Entry = { agentId: string; make: Make; sessions: Map<string, StreamableHTTPServerTransport> };

const byToken = new Map<string, Entry>();
let server: Server | null = null;
let port = 0;

async function listen(): Promise<number> {
  if (server && port) return port;
  server = createServer((req, res) => void handle(req, res).catch(() => {
    if (!res.headersSent) res.writeHead(500).end();
  }));
  await new Promise<void>((resolve, reject) => {
    server!.once('error', reject);
    server!.listen(0, '127.0.0.1', () => resolve());
  });
  server.unref();
  port = (server.address() as AddressInfo).port;
  return port;
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  if (req.method !== 'POST') return undefined;
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : undefined;
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  const m = /^\/mcp\/([A-Za-z0-9_-]+)\/?$/.exec(new URL(req.url ?? '/', 'http://x').pathname);
  const entry = m ? byToken.get(m[1]) : undefined;
  if (!entry) {
    res.writeHead(404).end();
    return;
  }
  let body: unknown;
  try {
    body = await readBody(req);
  } catch {
    res.writeHead(400).end();
    return;
  }
  const sid = req.headers['mcp-session-id'];
  const existing = typeof sid === 'string' ? entry.sessions.get(sid) : undefined;
  if (existing) {
    await existing.handleRequest(req, res, body);
    return;
  }
  if (req.method !== 'POST' || !isInitializeRequest(body)) {
    res.writeHead(typeof sid === 'string' ? 404 : 400, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'No such session' }, id: null }));
    return;
  }
  const mcp = entry.make();
  const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
    onsessioninitialized: (id) => {
      entry.sessions.set(id, transport);
    },
  });
  transport.onclose = () => {
    if (transport.sessionId) entry.sessions.delete(transport.sessionId);
    void mcp.close().catch(() => {});
  };
  await mcp.connect(transport);
  await transport.handleRequest(req, res, body);
}

/** Serve `make`'s tools for one agent process: its URL, and a function that stops serving them. */
export async function serveHelmTools(agentId: string, make: Make): Promise<{ url: string; stop: () => void }> {
  const p = await listen();
  const token = randomBytes(24).toString('base64url');
  const entry: Entry = { agentId, make, sessions: new Map() };
  byToken.set(token, entry);
  return {
    url: `http://127.0.0.1:${p}/mcp/${token}`,
    stop: () => {
      byToken.delete(token);
      for (const t of entry.sessions.values()) void t.close().catch(() => {});
      entry.sessions.clear();
    },
  };
}

/** Agents whose tools are served now (tests). */
export const servedAgents = () => [...byToken.values()].map((e) => e.agentId);
