// Page-load measurement on a copy of real data: for each main page of the largest project, the requests the page
// makes, their bytes and server time, and the time to first content, at phone emulation (390 px, CPU 4x slower,
// a 4G-like network: 40 ms round trip, 20 Mbit/s down).
//
//   S=.claude/skills/helm-ui-check/scripts
//   node $S/scratch.mjs start --copy-db ~/.helm/helm.db      # a consistent copy; never the live file
//   node server/checks/pageload.ts [--name N] [--runs 3] [--out result.json] [--only home,work]
//
// Every page opens in a fresh tab with the HTTP cache emptied and the app's device cache (web/src/cache.ts) emptied, so
// nothing is warm from the page before; then once more in another fresh tab with the device cache that first visit
// left (a second visit: "warm", the page shown from the cache while it is revalidated). "First content" is
// the first frame where the page shows no loading placeholder and its main area holds real content (FIRST_CONTENT
// below). Reported per page: the median over --runs of ttfc (ms), requests, total KB, the first (largest) API response's
// KB, and the server time of the slowest API request (ms from request sent to first response byte).
import '../testenv.ts';
import { writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const S = join(repo, '.claude/skills/helm-ui-check/scripts');
const arg = (k: string, d?: string) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1] : d;
};
const B: any = await import(join(S, 'browser.mjs'));
const Sc: any = await import(join(S, 'scratch.mjs'));
const inst = Sc.readInstance(arg('name') ?? Sc.defaultName());
if (!inst) throw new Error('No scratch instance: start one with scratch.mjs start --copy-db');
const runs = Number(arg('runs', '3'));
const only = arg('only')?.split(',');

// Pick the largest project, its longest task thread and longest discussion, and the newest chat message.
const db = new DatabaseSync(join(inst.dir, 'data', 'helm.db'), { readOnly: true });
const one = (sql: string, ...a: any[]) => db.prepare(sql).get(...a) as any;
const P = one(`SELECT project_id id FROM tasks GROUP BY project_id ORDER BY count(*) DESC LIMIT 1`).id as string;
const longest = (kind: string) =>
  one(`SELECT t.id FROM tasks t JOIN task_messages m ON m.task_id = t.id WHERE t.project_id = ? AND t.kind = ? GROUP BY t.id ORDER BY count(*) DESC LIMIT 1`, P, kind)?.id;
const task = longest('task');
const disc = longest('discussion');
const director = one(`SELECT id FROM agents WHERE project_id = ? AND role_id = 'director' ORDER BY created_at DESC LIMIT 1`, P)?.id;
const chatEvent = director && one(`SELECT id FROM events WHERE agent_id = ? AND kind = 'text' ORDER BY id DESC LIMIT 1`, director)?.id;
db.close();

const PAGES: [string, string][] = [
  ['Home', `#/p/${P}`],
  ['Work', `#/p/${P}/work`],
  ['Long task', `#/p/${P}/tasks/${task}`],
  ['Long discussion', `#/p/${P}/discussions/${disc}`],
  ['Chat', chatEvent ? `#/p/${P}/chat/${chatEvent}` : `#/p/${P}`],
  ['Spec', `#/p/${P}/spec`],
  ['Needs you', `#/home/needs`],
  ['Previews', `#/p/${P}/gallery`],
  ['History', `#/p/${P}/overview/journal`],
  ['Telemetry', `#/system/telemetry`],
  ['Dashboards', `#/p/${P}/dashboards`],
  ['Glossary', `#/p/${P}/glossary`],
  ['Tools', `#/p/${P}/tools`],
  ['System', `#/system`],
];

// Runs in the page every frame: true once nothing shows a loading placeholder and the main area holds content.
const FIRST_CONTENT = `() => {
  const busy = document.querySelector('.loading, .skeleton, [aria-busy="true"]');
  if (busy) return false;
  const main = document.querySelector('.project-body, .system-page, main, #root');
  if (!main) return false;
  return (main.innerText || '').trim().length > 40;
}`;

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

async function measure(b: any, route: string, warm = false) {
  const p = await b.page({ device: 'phone', base: inst.url, cookie: inst.cookie });
  // A first visit starts with the HTTP cache emptied; the second keeps what the first filled (the app's scripts), as a
  // phone does.
  if (!warm) await p.send('Network.clearBrowserCache');
  if (!warm) await p.send('Storage.clearDataForOrigin', { origin: new URL(inst.url).origin, storageTypes: 'indexeddb,local_storage' });
  await p.send('Network.emulateNetworkConditions', { offline: false, latency: 40, downloadThroughput: (20e6 / 8), uploadThroughput: (5e6 / 8) });
  await p.throttle(4);
  // Bytes and timing for each request of this tab.
  const reqs = new Map<string, { url: string; bytes: number; server: number; start: number; type: string }>();
  const off = b.on((m: any) => {
    if (m.sessionId !== p.sessionId) return;
    const q = m.params;
    if (m.method === 'Network.requestWillBeSent') reqs.set(q.requestId, { url: q.request.url, bytes: 0, server: 0, start: q.timestamp, type: q.type });
    else if (m.method === 'Network.responseReceived') {
      const r = reqs.get(q.requestId);
      const t = q.response.timing;
      if (r && t) r.server = Math.max(0, t.receiveHeadersStart ?? t.receiveHeadersEnd) - t.sendEnd;
    } else if (m.method === 'Network.loadingFinished') {
      const r = reqs.get(q.requestId);
      if (r) r.bytes = q.encodedDataLength;
    }
  });
  // The page's own clock: the frame on which first content appears, from navigation start.
  await p.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => { const f = ${FIRST_CONTENT}; const tick = () => { try { if (f()) { window.__ttfc = performance.now(); return; } } catch {} requestAnimationFrame(tick); }; requestAnimationFrame(tick); })();`,
  });
  await p.go(route, { wait: 300, timeout: 30000 });
  const end = Date.now() + 20000;
  let ttfc: number | null = null;
  while (Date.now() < end && (ttfc = await p.eval(() => (window as any).__ttfc ?? null)) === null) await new Promise((r) => setTimeout(r, 100));
  off();
  // What the page cached is written now (as when a phone hides the page), for the warm visit after it.
  if (!warm) {
    await p.eval(() => dispatchEvent(new Event('pagehide')));
    await new Promise((r) => setTimeout(r, 400));
  }
  await p.close();
  const api = [...reqs.values()].filter((r) => r.url.includes('/api/') && r.type !== 'EventSource' && !r.url.includes('/api/stream'));
  const all = [...reqs.values()].filter((r) => r.type !== 'EventSource');
  return {
    ttfc: ttfc === null ? 20000 : Math.round(ttfc),
    requests: api.length,
    kb: Math.round(api.reduce((n, r) => n + r.bytes, 0) / 1024),
    allKb: Math.round(all.reduce((n, r) => n + r.bytes, 0) / 1024),
    maxKb: Math.round(Math.max(0, ...api.map((r) => r.bytes)) / 1024),
    serverMs: Math.round(Math.max(0, ...api.map((r) => r.server))),
    biggest: api.sort((a, b) => b.bytes - a.bytes).slice(0, 3).map((r) => `${new URL(r.url).pathname} ${Math.round(r.bytes / 1024)}KB ${Math.round(r.server)}ms`),
  };
}

const b = await B.launch();
const results: any[] = [];
try {
  // One warm-up so the server's own caches and SQLite's page cache are in the state a running Helm has.
  await measure(b, PAGES[0][1]);
  for (const [name, route] of PAGES) {
    if (only && !only.some((o) => name.toLowerCase().startsWith(o.toLowerCase()))) continue;
    const rs: any[] = [];
    const ws: any[] = [];
    for (let i = 0; i < runs; i++) {
      rs.push(await measure(b, route));
      ws.push(await measure(b, route, true));
    }
    const pick = (k: string, xs = rs) => median(xs.map((r: any) => r[k]));
    const row = {
      page: name, route, ttfc: pick('ttfc'), requests: pick('requests'), kb: pick('kb'), allKb: pick('allKb'), maxKb: pick('maxKb'), serverMs: pick('serverMs'),
      warmTtfc: pick('ttfc', ws), warmKb: pick('kb', ws), warmMaxKb: pick('maxKb', ws), biggest: rs[rs.length - 1].biggest,
    };
    results.push(row);
    console.log(JSON.stringify(row));
  }
} finally {
  await b.close();
}
const out = arg('out');
if (out) writeFileSync(out, JSON.stringify({ project: P, at: Date.now(), results }, null, 1));
const slow = results.filter((r) => r.ttfc >= 1000 || r.maxKb > 200 || r.warmTtfc >= 700);
console.log(slow.length ? `over budget (1 s to first content, 200 KB first request, 700 ms on a second visit): ${slow.map((r) => r.page).join(', ')}` : 'every page under budget');
