// Where tokens go that buy nothing: a ranked audit of one window (default the last 7 days) on a copy of helm.db.
//
//   node server/checks/tokenwaste.ts --db <helm.db or a backup of it> [--days 7] [--end 2026-12-06] [--json out.json]
//
// The source is opened read-only and copied with backup() into scratch first: the live file is never read in place.
// Every figure comes from token_usage (Helm's own per-turn record) and the events table (transcripts):
//   counted  = tokens (new input + output + cache writes), what Helm shows everywhere;
//   new      = work_in (input new to the conversation), out = work_out (output),
//   rewrite  = counted - new - out (context the conversation already held, written to the cache again: expiry or resume),
//   reread   = resent - rewrite (cached context read again on every call; about a tenth of the price of input).
// Rows recorded before the split (no work_in) count their tokens as new input. Subagent rows have no split.
// Dollars are list prices (PRICE) applied to those kinds; the SDK's own cost has the same restart fault as the counts.
import '../testenv.ts';
import { SCRATCH } from '../testenv.ts';
import { DatabaseSync, backup } from 'node:sqlite';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const arg = (k: string) => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const src = arg('--db');
if (!src) throw new Error('--db <helm.db, or a backup of it> is required');
const DAYS = Number(arg('--days') ?? 7);
const END = arg('--end') ? Date.parse(arg('--end')!) + 86400_000 : Date.now();
const FROM = END - DAYS * 86400_000;
const copy = join(SCRATCH, 'helm.db');
await backup(new DatabaseSync(src, { readOnly: true }), copy);
const db = new DatabaseSync(copy, { readOnly: true });
type R = Record<string, any>;
const all = (sql: string, ...p: any[]) => db.prepare(sql).all(...p) as R[];

// ---------------------------------------------------------------------------------------------------- helpers
const M = (n: number) => (n / 1e6).toFixed(n >= 1e8 ? 0 : n >= 1e7 ? 1 : 2) + 'M';
const pct = (a: number, b: number) => (b ? ((100 * a) / b).toFixed(1) : '0') + '%';
const parse = (s: string) => {
  try {
    return JSON.parse(s);
  } catch {
    return {};
  }
};
const MODEL: Record<string, string> = { deep: "Fable", skilled: "Opus", routine: "Sonnet", light: "Haiku" };
// List prices per million tokens (input, output, cache read); a cache write is 1.25x input. Subscription use is not billed
// this way, but the plan's limits weigh the kinds alike, so this is the fairest single weight.
const PRICE: Record<string, [number, number, number]> = { Fable: [8, 40, 0.2], Opus: [4, 20, 0.2], Sonnet: [2, 10, 0.1], Haiku: [0.1, 0.5, 0.01] };
const usdOf = (model: string, w: { new: number; rewrite: number; out: number; reread: number }) => {
  const [i, o, r] = PRICE[model] ?? PRICE.Opus;
  return ((w.new + w.rewrite) * i * 1.25 + w.out * o + w.reread * r) / 1e6;
};
const out: R = { window: { from: new Date(FROM).toISOString(), to: new Date(END).toISOString() } };
const table = (title: string, cols: string[], rows: (string | number)[][]) => {
  console.log(`\n## ${title}\n`);
  console.log('| ' + cols.join(' | ') + ' |');
  console.log('|' + cols.map(() => '---').join('|') + '|');
  for (const r of rows) console.log('| ' + r.join(' | ') + ' |');
};

// ---------------------------------------------------------------------------------------------------- rows
const agents = new Map<string, R>(all('SELECT id, project_id, parent_id, role_id, name, model, task_id FROM agents').map((a) => [a.id, a]));
const projects = new Map<string, string>(all('SELECT id, name FROM projects').map((p) => [p.id, p.name]));
// Phantom tokens: a row can count far more than its calls could have sent. A row's calls sent at most resent + new +
// output; a turn's delta of the session's running total goes wrong when that total restarts (turnDelta in usage.ts
// takes the whole new total). Rows over 5M beyond that bound (or over 5M with no calls recorded) are capped to it and
// their excess reported apart; smaller excesses are SDK subagents' share and stay.
const phantom: R[] = [];
const usage: R[] = all('SELECT * FROM token_usage WHERE at >= ? AND at < ? ORDER BY at', FROM, END).map((r): R => {
  const bound = r.resent == null ? (r.who !== 'subagent' && r.work_in != null ? Number(r.work_in) + Number(r.work_out ?? 0) : Infinity) : Number(r.resent) + Number(r.work_in ?? 0) + Number(r.work_out ?? 0);
  let counted = Number(r.tokens);
  if (counted - bound > 5e6) {
    phantom.push({ id: r.id, agent: r.agent_id, project: r.project_id, recorded: counted, bound, at: r.at });
    counted = bound;
  }
  const outT = Number(r.work_out ?? 0);
  const newT = r.work_in == null ? Math.max(0, counted - outT) : Number(r.work_in);
  const rewrite = Math.max(0, counted - newT - outT);
  const reread = Math.max(0, Number(r.resent ?? 0) - rewrite);
  const a = agents.get(r.agent_id);
  const role = r.who === 'subagent' ? 'subagent' : r.who ?? (a && !a.parent_id ? 'director' : 'builder');
  const model = MODEL[r.tier ?? ""] ?? "Opus";
  return { ...r, counted, out: outT, new: newT, rewrite, reread, role, model, usd: usdOf(model, { new: newT, rewrite, out: outT, reread }) };
});
const TOTAL = usage.reduce((n, r) => n + r.counted, 0);
const TOTAL_REREAD = usage.reduce((n, r) => n + r.reread, 0);
const USD = usage.reduce((n, r) => n + r.usd, 0);
out.total = TOTAL;

// ---------------------------------------------------------------------------------------------------- 1. totals
type Sum = { usd: number; counted: number; new: number; rewrite: number; out: number; reread: number; n: number };
const sum = (rows: R[]): Sum => rows.reduce<Sum>((s, r) => ({ usd: s.usd + (r.usd ?? 0), counted: s.counted + r.counted, new: s.new + r.new, rewrite: s.rewrite + r.rewrite, out: s.out + r.out, reread: s.reread + r.reread, n: s.n + 1 }), { usd: 0, counted: 0, new: 0, rewrite: 0, out: 0, reread: 0, n: 0 });
const groupBy = <T>(xs: T[], k: (x: T) => string) => {
  const m = new Map<string, T[]>();
  for (const x of xs) m.set(k(x), [...(m.get(k(x)) ?? []), x]);
  return m;
};
console.log(`# Token waste audit, ${out.window.from.slice(0, 10)} to ${out.window.to.slice(0, 10)}`);
const noResent = usage.filter((r) => r.role !== 'subagent' && r.resent == null).length;
if (noResent) console.log(`\nNote: ${noResent} of ${usage.filter((r) => r.role !== 'subagent').length} turn rows have no re-send figure (recorded before Nov 27 2026): cached re-reads are undercounted.`);
const PHANTOM = phantom.reduce((n, p) => n + p.recorded - p.bound, 0);
console.log(`\nCounted tokens: ${M(TOTAL)} in ${usage.length} turn rows; cached re-reads besides: ${M(TOTAL_REREAD)}; list-price weight of all of it: \$${USD.toFixed(0)}.`);
console.log(`Phantom tokens left out (recorded, never sent: ${phantom.length} rows): ${M(PHANTOM)}, ${pct(PHANTOM, TOTAL + PHANTOM)} of what token_usage records. Rows: ${phantom.map((p) => `#${p.id} ${M(p.recorded)}`).join(', ')}.`);
out.phantom = { tokens: PHANTOM, rows: phantom };
const byRM = [...groupBy(usage, (r) => `${r.role} · ${r.model}`)].map(([k, rows]) => ({ k, ...sum(rows) })).sort((a, b) => b.counted - a.counted);
table('Totals by role and model', ["role · model", "rows", "counted", "share", "\$ (list)", "\$ share", "new input", "cache re-writes", "output", "cached re-reads"], byRM.map((g) => [g.k, g.n, M(g.counted), pct(g.counted, TOTAL), g.usd.toFixed(0), pct(g.usd, USD), M(g.new), M(g.rewrite), M(g.out), M(g.reread)]));
out.byRoleModel = byRM;
const byProject = [...groupBy(usage, (r) => r.project_id)].map(([k, rows]) => ({ k, name: projects.get(k) ?? k, ...sum(rows), dir: sum(rows.filter((r) => r.role === 'director')).counted })).sort((a, b) => b.counted - a.counted);
table('By project', ['project', 'counted', 'share', 'director part'], byProject.map((g) => [g.name, M(g.counted), pct(g.counted, TOTAL), pct(g.dir, g.counted)]));
out.byProject = byProject;

// ---------------------------------------------------------------------------------------------------- turns
// A turn is an agent's result event; its cause is the first inbound message since its previous result; its tokens are the
// agent's usage rows in (previous result, this result].
const events = all("SELECT id, agent_id, ts, kind, data FROM events WHERE ts >= ? AND ts < ? AND kind IN ('inbound', 'result') ORDER BY agent_id, id", FROM - 86400_000, END + 3600_000);
const usageByAgent = groupBy(usage.filter((r) => r.role !== 'subagent'), (r) => r.agent_id);
type Turn = { agent: string; project: string; role: string; at: number; prevAt: number; cause: string; inbound: string; reply: string; cost: number; counted: number; new: number; rewrite: number; out: number; reread: number; context: number; task: string | null; inbounds: number };
const turns: Turn[] = [];
const causeOf = (d: R): string => {
  const kind = d.from?.kind ?? 'unknown';
  const text: string = String(d.text ?? '');
  const tag = text.match(/^\s*<([a-z-]+)/)?.[1];
  if (kind === 'user') return tag === 'task-message' ? 'user: task message' : tag === 'discussion-message' ? 'user: discussion message' : tag === 'user-answer' ? 'user: answer to a request' : tag ? `user: ${tag}` : 'user: chat message';
  if (kind === 'agent') return `agent: ${tag ?? 'message'}`;
  if (tag === 'helm-note') {
    const k = text.match(/^\s*<helm-note kind="([^"]+)"/)?.[1];
    if (k) return `helm-note: ${k}`;
    const body = text.replace(/<[^>]+>/g, ' ').trim();
    if (/user is (still )?away|user is back|nothing is running/i.test(body)) return 'helm-note: away / idle nudge';
    const norm = body.replace(/"[^"]*"/g, "X").replace(/\[\[[^\]]*\]\]/g, "").replace(/\s+/g, " ");
    if (/^the task X is ready/i.test(norm)) return "helm-note: task ready (dependencies done)";
    return "helm-note: " + norm.split(/\s+/).slice(0, 4).join(' ').toLowerCase();
  }
  return `${kind}: ${tag ?? 'message'}`;
};
for (const [agentId, evs] of groupBy(events, (e) => e.agent_id)) {
  const a = agents.get(agentId);
  if (!a) continue;
  const rows = usageByAgent.get(agentId) ?? [];
  let pending: R[] = [];
  let prevAt = 0;
  let ri = 0;
  for (const e of evs) {
    const d = parse(e.data);
    if (e.kind === 'inbound') {
      pending.push({ ...d, ts: e.ts });
      continue;
    }
    if (e.ts >= FROM) {
      while (ri < rows.length && rows[ri].at <= prevAt) ri++;
      const mine: R[] = [];
      while (ri < rows.length && rows[ri].at <= e.ts + 1000) mine.push(rows[ri++]);
      const s = sum(mine);
      const first = pending[0];
      turns.push({
        agent: agentId, project: a.project_id, role: a.parent_id ? 'builder' : 'director', at: e.ts, prevAt, cause: first ? causeOf(first) : 'no inbound (continued)',
        inbound: String(first?.text ?? '').slice(0, 400), reply: String(d.text ?? ''), cost: s.usd, ...s, context: Math.max(0, ...mine.map((r) => Number(r.context ?? 0))),
        task: mine.find((r) => r.task_id)?.task_id ?? null, inbounds: pending.length,
      });
    }
    pending = [];
    prevAt = e.ts;
  }
}
const dirTurns = turns.filter((t) => t.role === 'director');
const DIR = dirTurns.reduce((n, t) => n + t.counted, 0);
const DIR_ALL = usage.filter((r) => r.role === 'director').reduce((n, r) => n + r.counted, 0);
const DIR_USD = usage.filter((r) => r.role === "director").reduce((n, r) => n + r.usd, 0);
console.log(`\nDirector turns matched: ${dirTurns.length}, ${M(DIR)} of the director's ${M(DIR_ALL)} counted tokens, \$${dirTurns.reduce((n, t) => n + t.cost, 0).toFixed(0)} at list price.`);
const byCause = [...groupBy(dirTurns, (t) => t.cause)].map(([k, ts]) => ({ k, turns: ts.length, ...sum(ts), cost: ts.reduce((n, t) => n + t.cost, 0), ctx: ts.reduce((n, t) => n + t.context, 0) / ts.length })).sort((a, b) => b.counted - a.counted);
table('Director turns by cause', ['cause', 'turns', 'counted', 'share of director', 'per turn', 'of it re-written context', 'avg context', "\$ (list)", "\$ share of director"], byCause.map((g) => [g.k, g.turns, M(g.counted), pct(g.counted, DIR_ALL), M(g.counted / g.turns), pct(g.rewrite, g.counted), M(g.ctx), g.cost.toFixed(0), pct(g.cost, DIR_USD)]));
out.directorByCause = byCause;


// ---------------------------------------------------------------------------------------------------- 3. cache expiry
// A row's re-written context, by the gap since the agent's previous row. The cache lives 5 minutes; a 1-hour cache costs
// 2x input to write instead of 1.25x, so it pays for a gap of 5 to 60 minutes once a context is read again within the hour.
const priceIn = (m: string) => (PRICE[m] ?? PRICE.Opus)[0];
const priceRead = (m: string) => (PRICE[m] ?? PRICE.Opus)[2];
const gapBucket = (g: number) => (g < 5 * 60e3 ? 'a <5 min' : g < 60 * 60e3 ? 'b 5–60 min' : g < 6 * 3600e3 ? 'c 1–6 h' : 'd >6 h or first');
const lastAt = new Map<string, number>();
const expiry: R[] = [];
for (const r of usage) {
  if (r.role === 'subagent') continue;
  const prev = lastAt.get(r.agent_id);
  lastAt.set(r.agent_id, r.at);
  expiry.push({ role: r.role, model: r.model, bucket: gapBucket(prev == null ? Infinity : r.at - prev), rewrite: r.rewrite, usd: (r.rewrite * priceIn(r.model) * 1.25) / 1e6, agent: r.agent_id, id: r.id });
}
const expRows = [...groupBy(expiry, (e) => `${e.role} · ${e.bucket.slice(2)}`)].map(([k, es]) => ({ k, n: es.filter((e) => e.rewrite > 1000).length, rewrite: es.reduce((n, e) => n + e.rewrite, 0), usd: es.reduce((n, e) => n + e.usd, 0) })).sort((a, b) => a.k.localeCompare(b.k));
table('Re-written context (cache expired or session resumed), by gap since the agent\'s previous turn', ['role · gap', 'turns with a re-write', 're-written', '$ (list)'], expRows.map((g) => [g.k, g.n, M(g.rewrite), g.usd.toFixed(0)]));
// What a 1-hour cache would change, per role: re-writes after 5–60 min become reads, but every cache write (new input and
// re-writes) costs 2x input instead of 1.25x. A keep-alive call every 4.5 min re-reads the context ~12 times an hour,
// about what one re-write costs: no cheaper either.
out.ttl = {};
for (const role of ['director', 'builder']) {
  const rs = usage.filter((r) => r.role === role);
  const midR = expiry.filter((e) => e.role === role && e.bucket.startsWith('b'));
  const saved = midR.reduce((n, e) => n + e.usd - (e.rewrite * priceRead(e.model)) / 1e6, 0);
  const dearer = rs.reduce((n, r) => n + ((r.new + r.rewrite) * priceIn(r.model) * 0.75) / 1e6, 0) - midR.reduce((n, e) => n + (e.rewrite * priceIn(e.model) * 0.75) / 1e6, 0);
  console.log(`\n1-hour cache, ${role}: saves $${saved.toFixed(0)} of re-writes after 5–60 min, costs $${dearer.toFixed(0)} more on writes: net $${(saved - dearer).toFixed(0)}.`);
  out.ttl[role] = saved - dearer;
}
out.expiry = expRows;

// ---------------------------------------------------------------------------------------------------- 4. context size
// Every call re-reads the whole context. Re-reads and re-writes above a cap of 200k (what a fresh session, a summary or
// clearing old tool results would hold) are what a smaller context would save.
const CAP = 200_000;
const ctxBucket = (c: number) => (c < 100e3 ? 'a <100k' : c < 200e3 ? 'b 100–200k' : c < 400e3 ? 'c 200–400k' : c < 700e3 ? 'd 400–700k' : 'e ≥700k');
const ctxRows = [...groupBy(usage.filter((r) => r.role !== 'subagent' && r.context), (r) => `${r.role} · ${ctxBucket(Number(r.context))}`)].map(([k, rs]) => {
  const over = rs.reduce((n, r) => n + Math.max(0, 1 - CAP / Number(r.context)) * ((r.reread * priceRead(r.model) + r.rewrite * priceIn(r.model) * 1.25) / 1e6), 0);
  return { k, ...sum(rs), over };
}).sort((a, b) => a.k.localeCompare(b.k));
table('Turns by the context they held (last call)', ['role · context', 'turns', 'cached re-reads', 're-written', '$ (list)', '$ above a 200k cap'], ctxRows.map((g) => [g.k.replace(/ [a-e] /, ' '), g.n, M(g.reread), M(g.rewrite), g.usd.toFixed(0), g.over.toFixed(0)]));
out.context = ctxRows;

// ---------------------------------------------------------------------------------------------------- 5. turns that did nothing
const NOOP = /nothing (to do|new|for me|further)|no action|stay(ing)? idle|remain(ing)? idle|nothing changed|already (filed|asked|done|answered|handled)|no change|still (blocked|waiting)|^(ok|noted|acknowledged|done)\b|is still (blocked|waiting)/i;
const noop = dirTurns.filter((t) => t.reply.length < 400 && (NOOP.test(t.reply) || t.reply.trim() === '') && !t.cause.startsWith('user: chat'));
const noopBy = [...groupBy(noop, (t) => t.cause)].map(([k, ts]) => ({ k, turns: ts.length, ...sum(ts), ex: ts.slice(0, 2).map((t) => t.reply.replace(/\s+/g, ' ').slice(0, 90)) })).sort((a, b) => b.usd - a.usd);
table('Director turns that did nothing (short reply: nothing to do, still waiting, already done)', ['cause', 'turns', 'counted', '$ (list)', 'example reply'], noopBy.slice(0, 12).map((g) => [g.k, g.turns, M(g.counted), g.usd.toFixed(0), g.ex[0] ?? '']));
const noopUsd = noop.reduce((n, t) => n + t.cost, 0);
console.log(`\nAll of them: ${noop.length} turns, ${M(noop.reduce((n, t) => n + t.counted, 0))} counted, $${noopUsd.toFixed(0)} (${pct(noopUsd, DIR_USD)} of the director).`);
out.noop = { turns: noop.length, usd: noopUsd, byCause: noopBy };
// Duplicate notes: the same text to the same agent within 2 minutes, and the turns they caused.
const inb = all("SELECT agent_id, ts, data FROM events WHERE kind = 'inbound' AND ts >= ? AND ts < ? ORDER BY agent_id, ts", FROM, END);
let dups = 0;
const dupKinds = new Map<string, number>();
for (let i = 1; i < inb.length; i++) {
  const a = inb[i - 1], b = inb[i];
  if (a.agent_id !== b.agent_id || b.ts - a.ts > 120e3) continue;
  const ta = String(parse(a.data).text ?? ''), tb = String(parse(b.data).text ?? '');
  // The whole text: batches of different permission requests share their first lines.
  const norm = (s: string) => s.replace(/\d+/g, '#');
  if (norm(ta) === norm(tb)) {
    dups++;
    const k = causeOf(parse(b.data));
    dupKinds.set(k, (dupKinds.get(k) ?? 0) + 1);
  }
}
console.log(`\nDuplicate inbound messages (same text, same agent, within 2 min): ${dups}. By cause: ${[...dupKinds].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, n]) => `${k} ${n}`).join('; ')}.`);
out.duplicates = { n: dups, byCause: Object.fromEntries(dupKinds) };
// Away nudges: how many in a row the director got with nothing happening between them.
const away = dirTurns.filter((t) => t.cause === 'helm-note: away / idle nudge');
const awayUsd = away.reduce((n, t) => n + t.cost, 0);
console.log(`Away / idle nudges: ${away.length} turns, $${awayUsd.toFixed(0)}; ${away.filter((t) => NOOP.test(t.reply) || t.reply.length < 250).length} of them answered in under 250 characters or with nothing to do. Median context ${M(away.map((t) => t.context).sort((a, b) => a - b)[Math.floor(away.length / 2)] ?? 0)}.`);
out.away = { turns: away.length, usd: awayUsd };

// ---------------------------------------------------------------------------------------------------- 6. builders
// Per builder (an agent with a parent, not a subagent) active in the window: its tool calls and results from events.
// Turn rows are too coarse to split a turn's tokens by call, so a stretch's share is estimated by its share of calls.
const builderIds = new Set(usage.filter((r) => r.role === 'builder').map((r) => r.agent_id));
const toolEv = all("SELECT agent_id, ts, kind, data FROM events WHERE ts >= ? AND ts < ? AND kind IN ('tool', 'tool_result') ORDER BY agent_id, id", FROM, END).filter((e) => builderIds.has(e.agent_id));
const usdByAgent = new Map<string, number>();
for (const r of usage) if (r.role === 'builder') usdByAgent.set(r.agent_id, (usdByAgent.get(r.agent_id) ?? 0) + r.usd);
const B = { calls: 0, beforeEdit: 0, beforeEditUsd: 0, noEdit: 0, noEditUsd: 0, rereads: 0, rereadCapped: 0, repeatCmd: 0, failed: 0, failedSame: 0, polls: 0, pollUsd: 0 };
const bigByTool = new Map<string, { n: number; all: number }>();
const failByTool = new Map<string, number>();
const examples: Record<string, string[]> = { beforeEdit: [], reread: [], repeat: [], poll: [] };
const POLL = /\bsleep\s+\d|while .*; do|until .*; do|tail -f|watch /;
for (const [agentId, evs] of groupBy(toolEv, (e) => e.agent_id)) {
  const calls = evs.filter((e) => e.kind === 'tool').map((e) => ({ ...parse(e.data), ts: e.ts }));
  const results = new Map(evs.filter((e) => e.kind === 'tool_result').map((e) => [parse(e.data).id, parse(e.data)]));
  if (!calls.length) continue;
  const usd = usdByAgent.get(agentId) ?? 0;
  const perCall = usd / calls.length;
  B.calls += calls.length;
  const firstEdit = calls.findIndex((c) => ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(c.name));
  if (firstEdit < 0) {
    B.noEdit++;
    B.noEditUsd += usd;
  } else {
    B.beforeEdit += firstEdit;
    B.beforeEditUsd += firstEdit * perCall;
    if (firstEdit > 60 && examples.beforeEdit.length < 3) examples.beforeEdit.push(`${agentId} (${firstEdit} calls)`);
  }
  const seenRead = new Map<string, number>();
  const seenCmd = new Map<string, number>();
  for (const c of calls) {
    const input = typeof c.input === 'string' ? parse(c.input) : (c.input ?? {});
    const res = results.get(c.id);
    const len = String(res?.text ?? '').length;
    const b = bigByTool.get(c.name) ?? { n: 0, all: 0 };
    b.all++;
    if (len >= 2400) b.n++;
    bigByTool.set(c.name, b);
    if (res?.error) {
      B.failed++;
      failByTool.set(c.name, (failByTool.get(c.name) ?? 0) + 1);
    }
    if (c.name === 'Read' && input.file_path) {
      const key = `${input.file_path}:${input.offset ?? 0}`;
      if (seenRead.has(key)) {
        B.rereads++;
        if (len >= 2400) B.rereadCapped++;
        if (examples.reread.length < 3 && seenRead.get(key) === 1) examples.reread.push(`${agentId} ${String(input.file_path).split('/').slice(-2).join('/')}`);
      }
      seenRead.set(key, (seenRead.get(key) ?? 0) + 1);
    }
    if (c.name === 'Bash' && input.command) {
      const cmd = String(input.command);
      const n = (seenCmd.get(cmd) ?? 0) + 1;
      seenCmd.set(cmd, n);
      if (n > 1) {
        B.repeatCmd++;
        if (res?.error) B.failedSame++;
        if (n === 3 && examples.repeat.length < 3) examples.repeat.push(`${agentId} \`${cmd.replace(/^cd \S+ && /, "").slice(0, 60)}\``);
      }
      if (POLL.test(cmd)) {
        B.polls++;
        B.pollUsd += perCall;
        if (examples.poll.length < 3) examples.poll.push(`${agentId} \`${cmd.replace(/^cd \S+ && /, "").slice(0, 60)}\``);
      }
    }
  }
}
const BUSD = usage.filter((r) => r.role === 'builder').reduce((n, r) => n + r.usd, 0);
console.log(`\n## Builders\n`);
console.log(`- Tool calls: ${B.calls} by ${builderIds.size} builders, $${BUSD.toFixed(0)} at list price.`);
console.log(`- Finding code: ${pct(B.beforeEdit, B.calls)} of calls come before a builder's first edit (≈ $${B.beforeEditUsd.toFixed(0)} by share of calls); ${B.noEdit} builders never edited ($${B.noEditUsd.toFixed(0)}: measuring, reviewing or researching tasks, or stopped). Long searches: ${examples.beforeEdit.join(', ')}.`);
console.log(`- Same file and offset read again by the same builder: ${B.rereads} times (${B.rereadCapped} of them large results). E.g. ${examples.reread.join(', ')}.`);
console.log(`- The same Bash command run again by the same builder: ${B.repeatCmd} times (${B.failedSame} failed again). E.g. ${examples.repeat.join('; ')}.`);
console.log(`- Commands that sleep or poll: ${B.polls} (≈ $${B.pollUsd.toFixed(0)} by share of calls). E.g. ${examples.poll.join('; ')}.`);
console.log(`- Failed tool calls: ${B.failed} (${pct(B.failed, B.calls)}). By tool: ${[...failByTool].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, n]) => `${k} ${n}`).join(', ')}.`);
table('Large tool results (stored text cut at 2.5k characters, so these are at least ~600 tokens)', ['tool', 'calls', 'large results', 'share large'], [...bigByTool].sort((a, b) => b[1].n - a[1].n).slice(0, 10).map(([k, b]) => [k, b.all, b.n, pct(b.n, b.all)]));
out.builders = { ...B, usd: BUSD, big: Object.fromEntries(bigByTool), failByTool: Object.fromEntries(failByTool), examples };

// First prompt: a builder's whole first call (agents.start_context), what every later call re-reads at least.
const starts = all('SELECT id, start_context FROM agents WHERE start_context IS NOT NULL').filter((a) => builderIds.has(a.id)).map((a) => Number(a.start_context)).sort((a, b) => a - b);
if (starts.length) console.log(`\nBuilder first-call context: median ${M(starts[Math.floor(starts.length / 2)])}, p90 ${M(starts[Math.floor(starts.length * 0.9)])} over ${starts.length} builders (parts: server/checks/firstprompt.ts).`);
out.startContext = starts;

// ---------------------------------------------------------------------------------------------------- 7. tasks
const taskUsd = new Map<string, R>();
for (const r of usage) {
  if (!r.task_id) continue;
  const t = taskUsd.get(r.task_id) ?? { usd: 0, counted: 0, dir: 0, tiers: new Set<string>() };
  t.usd += r.usd;
  t.counted += r.counted;
  if (r.role === 'director') t.dir += r.usd;
  else t.tiers.add(r.model);
  taskUsd.set(r.task_id, t);
}
const tasks = new Map<string, R>(all('SELECT id, project_id, title, state, kind FROM tasks').map((t) => [t.id, t]));
const tele = new Map<string, R>(all('SELECT * FROM task_telemetry').map((t) => [t.task_id, t]));
const prog = new Map<string, R>(all('SELECT task_id, flags_total, replans_total FROM task_progress').map((t) => [t.task_id, t]));
const byState = (pred: (id: string, t: R) => boolean) => [...taskUsd].filter(([id, t]) => pred(id, t));
const dropped = byState((id) => tasks.get(id)?.state === 'dropped');
const flagged = byState((id) => Number(prog.get(id)?.flags_total ?? 0) > 0);
const reviewed = byState((id) => Number(tele.get(id)?.review_rounds ?? 0) > 0);
const followed = byState((id) => !!tele.get(id)?.followup_task_id);
const usdOfTasks = (xs: [string, R][]) => xs.reduce((n, [, t]) => n + t.usd, 0);
console.log(`\n## Tasks\n`);
console.log(`- Dropped tasks: ${dropped.length}, $${usdOfTasks(dropped).toFixed(0)}. E.g. ${dropped.sort((a, b) => b[1].usd - a[1].usd).slice(0, 3).map(([id, t]) => `${id} $${t.usd.toFixed(0)}`).join(', ')}.`);
console.log(`- Tasks the progress check flagged: ${flagged.length}, $${usdOfTasks(flagged).toFixed(0)}. E.g. ${flagged.sort((a, b) => b[1].usd - a[1].usd).slice(0, 3).map(([id, t]) => `${id} $${t.usd.toFixed(0)}`).join(', ')}.`);
console.log(`- Tasks with review rounds: ${reviewed.length}, $${usdOfTasks(reviewed).toFixed(0)} (director part $${reviewed.reduce((n, [, t]) => n + t.dir, 0).toFixed(0)}).`);
console.log(`- Tasks that got a follow-up task: ${followed.length}, $${usdOfTasks(followed).toFixed(0)}.`);
// Tier fit: finished Skilled/Deep tasks small enough for Routine (the tier guidance: well-scoped, a check, small): work
// under 1.5M counted and under 45 min of work. Saving: Opus to Sonnet is half the price per token.
const small = [...tele.values()].filter((t) => t.finished_at >= FROM && t.finished_at < END && t.state === 'done' && ['skilled', 'deep'].includes(t.tier) && taskUsd.has(t.task_id) && taskUsd.get(t.task_id)!.counted - Number(t.tokens_directing ?? 0) < 1.5e6 && Number(t.work_ms ?? t.active_ms ?? 0) < 45 * 60e3);
const smallUsd = small.reduce((n, t) => n + taskUsd.get(t.task_id)!.usd - taskUsd.get(t.task_id)!.dir, 0);
const doneSkilled = [...tele.values()].filter((t) => t.finished_at >= FROM && t.finished_at < END && t.state === 'done' && ['skilled', 'deep'].includes(t.tier)).length;
console.log(`- Tier fit: ${small.length} of ${doneSkilled} finished Skilled/Deep tasks were small (under 1.5M counted, 45 min of work): $${smallUsd.toFixed(0)} of building; at Routine about $${(smallUsd / 2).toFixed(0)} less. E.g. ${small.slice(0, 3).map((t) => t.task_id).join(', ')}.`);
out.tasks = { dropped: usdOfTasks(dropped), flagged: usdOfTasks(flagged), reviewed: usdOfTasks(reviewed), followed: usdOfTasks(followed), tierFit: smallUsd / 2, small: small.length };

// ---------------------------------------------------------------------------------------------------- 8. top 20
const topRows = [...usage].sort((a, b) => b.usd - a.usd).slice(0, 20);
table('Top 20 costliest turn rows', ['row', 'project', 'role · model', 'task', '$ (list)', 'counted', 're-reads', 'context'], topRows.map((r) => [r.id, projects.get(r.project_id) ?? r.project_id, `${r.role} · ${r.model}`, r.task_id ?? '', r.usd.toFixed(1), M(r.counted), M(r.reread), M(Number(r.context ?? 0))]));
const topTasks = [...taskUsd].sort((a, b) => b[1].usd - a[1].usd).slice(0, 20);
table('Top 20 costliest tasks', ['task', 'project', 'state', '$ (list)', 'director part', 'counted', 'progress flags', 'title'], topTasks.map(([id, t]) => [id, projects.get(tasks.get(id)?.project_id) ?? '', tasks.get(id)?.state ?? '', t.usd.toFixed(0), pct(t.dir, t.usd), M(t.counted), prog.get(id)?.flags_total ?? 0, String(tasks.get(id)?.title ?? '').slice(0, 50)]));
out.top = { rows: topRows.map((r) => r.id), tasks: topTasks.map(([id, t]) => ({ id, usd: t.usd })) };

if (arg('--json')) writeFileSync(arg('--json')!, JSON.stringify(out, (_, v) => (v instanceof Set ? [...v] : v), 1));
