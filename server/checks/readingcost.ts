// What builders read and whether they used it: for each of the last N finished fresh builders, how much of the text
// their reads put into context came from files they then changed or cited, and how much from files they never used
// again; and how much came from whole-file reads, ranges and searches.
//
//   node server/checks/readingcost.ts [--db <helm.db>] [--n 30] [--json out.json] [--files <agent id>: its files, U = used]
//
// Method (from the `events` table; a backup copy is read, never the live file):
// - Reads: Read (whole without offset/limit, else range); Grep (search); Bash pipelines whose first command is
//   cat/nl (whole, or range when piped into head/tail/sed/grep/rg), sed -n/head/tail/awk (range) or grep/rg (search).
//   A read's size is the length of its tool result (events clip results at 2500 characters but keep the count of the
//   rest, so the full length is known). Search output is split by its "path:" line prefixes; other output is split
//   evenly among the files the command read, and a command that also ran non-reading pipelines (a build, git) gives
//   them an even share, left out of the reading.
// - Used: a file the builder changed (Edit/Write/NotebookEdit, sed -i, perl -i, a shell redirect or tee, or its
//   task's commits in the project's repository) or cited (its name in the builder's text, final result, Helm tool
//   calls or commit messages). Files are matched by their last two path components, so worktree copies match.
// - Tokens are characters / 4.
import '../testenv.ts';
import { SCRATCH } from '../testenv.ts';
import { DatabaseSync, backup } from 'node:sqlite';
import { existsSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const arg = (k: string) => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const src = arg('--db') ?? join(homedir(), '.helm', 'helm.db');
const N = Number(arg('--n') ?? 30);
const copy = join(SCRATCH, 'readingcost.db');
await backup(new DatabaseSync(src, { readOnly: true }), copy);
const db = new DatabaseSync(copy, { readOnly: true });
type R = Record<string, any>;
const all = (sql: string, ...p: any[]) => db.prepare(sql).all(...p) as R[];
const parse = (s: string): R => {
  try {
    return JSON.parse(s) ?? {};
  } catch {
    return {};
  }
};

/** A file's key: its last two path components, so /…/helm-wt/x/server/a.ts and server/a.ts match. */
export const keyOf = (p: string) => p.replace(/^['"]|['"]$/g, '').replace(/\/+$/, '').split('/').filter(Boolean).slice(-2).join('/');
const baseOf = (p: string) => p.split('/').filter(Boolean).pop() ?? p;
const looksFile = (a: string) => !a.startsWith('-') && /[./]/.test(a) && !/^\d+(,\d+)?[pd]?$/.test(a) && !/[*?{}$`()<>|]/.test(a) && !/^[a-z]+:\/\//.test(a);
/** The full length of a clipped tool result (runtime.ts clip). */
const fullLen = (t: string) => {
  const m = /… \((\d+) more characters\)$/.exec(t);
  return m ? t.length - m[0].length + Number(m[1]) : t.length;
};

/** A tool call's input; events clip long ones (an Edit, a heredoc), so the leading fields are read by pattern then. */
function toolInput(s: string): R {
  const whole = parse(s);
  if (Object.keys(whole).length) return whole;
  const out: R = {};
  for (const k of ['file_path', 'notebook_path', 'path', 'command']) {
    const m = new RegExp(`"${k}":\\s*"((?:[^"\\\\]|\\\\.)*)`).exec(s);
    if (m) out[k] = parse(`"${m[1]}"`) || m[1];
    if (m && typeof out[k] !== 'string') out[k] = m[1];
  }
  for (const k of ['offset', 'limit']) {
    const m = new RegExp(`"${k}":\\s*(\\d+)`).exec(s);
    if (m) out[k] = Number(m[1]);
  }
  return out;
}

/** Reading that is not of project files: command output and logs, scratch files, search output without a path. */
const notFile = (k: string) => k === '(search)' || /\.(output|log)$/.test(k) || k.startsWith('tmp/') || !k.includes('.');

type Mode = 'whole' | 'range' | 'search';
type Read = { files: string[]; mode: Mode; chars: number; text: string; share: number };

/** Strip heredoc bodies and quoted strings' newlines, then split into pipelines (by ; && || newline) of commands (by |). */
function pipelines(cmd: string): string[][] {
  const noDoc = cmd.replace(/<<-?\s*['"]?(\w+)['"]?[^\n]*\n[\s\S]*?\n\1\b/g, '');
  return noDoc
    .split(/\n|;|&&|\|\|/)
    .map((p) => p.split(/\|/).map((c) => c.trim()).filter(Boolean))
    .filter((p) => p.length);
}
const words = (c: string): string[] => [...(c.match(/'[^']*'|"[^"]*"|\S+/g) ?? [])];
const SKIP = new Set(['cd', 'export', 'echo', 'mkdir', 'S', 'set', 'true', 'printf', 'wc', 'ls', 'test']);

/** What a Bash command read: one entry per reading pipeline, plus the count of other pipelines. */
function bashReads(cmd: string): { reads: { files: string[]; mode: Mode }[]; other: number } {
  const reads: { files: string[]; mode: Mode }[] = [];
  let other = 0;
  for (const pl of pipelines(cmd)) {
    const w = words(pl[0]);
    const prog = (w[0] ?? '').replace(/^.*\//, '');
    if (!prog || SKIP.has(prog) || /^\w+=/.test(prog)) continue;
    const files = w.slice(1).filter((a) => !a.startsWith('>')).map((a) => a.replace(/^['"]|['"]$/g, ''));
    const redirected = /(^|\s)>{1,2}\s*\S/.test(pl[0]);
    const filtered = pl.length > 1 && pl.slice(1).some((c) => /^(head|tail|sed|grep|rg|awk|cut)\b/.test(c));
    let mode: Mode | undefined;
    let args = files;
    if ((prog === 'cat' || prog === 'nl') && !redirected) mode = filtered ? 'range' : 'whole';
    else if (prog === 'sed' && w.includes('-n') && !w.some((a) => a.startsWith('-i'))) (mode = 'range'), (args = files.slice(1));
    else if (prog === 'head' || prog === 'tail') mode = 'range';
    else if (prog === 'awk' && !redirected) (mode = 'range'), (args = files.slice(1));
    else if (prog === 'grep' || prog === 'rg') {
      mode = 'search';
      const opts = w.slice(1).filter((a) => !a.startsWith('-'));
      args = opts.slice(1).map((a) => a.replace(/^['"]|['"]$/g, ''));
      // Patterns given with -e/-f leave every positional argument a path.
      if (w.some((a) => a === '-e')) args = opts.map((a) => a.replace(/^['"]|['"]$/g, ''));
    }
    if (!mode) {
      other++;
      continue;
    }
    const fs = args.filter(looksFile);
    if (fs.length || mode === 'search') reads.push({ files: fs, mode });
    else other++;
  }
  return { reads, other };
}

/** Files a Bash command changed. */
function bashWrites(cmd: string): string[] {
  const out: string[] = [];
  for (const pl of pipelines(cmd)) {
    for (const c of pl) {
      const w = words(c);
      const prog = (w[0] ?? '').replace(/^.*\//, '');
      if ((prog === 'sed' && w.some((a) => a.startsWith('-i'))) || (prog === 'perl' && w.some((a) => /^-\w*i/.test(a)))) out.push(...w.slice(1).filter(looksFile).slice(-1));
      if (prog === 'tee') out.push(...w.slice(1).filter(looksFile));
      if (prog === 'git' && w[1] === 'mv') out.push(...w.slice(2).filter(looksFile));
      for (const m of c.matchAll(/>{1,2}\s*([^\s;&|]+)/g)) if (looksFile(m[1]) && !m[1].startsWith('/dev/')) out.push(m[1]);
    }
  }
  // cat > file <<EOF bodies
  for (const m of cmd.matchAll(/cat\s*>\s*([^\s<]+)\s*<</g)) out.push(m[1]);
  return out;
}

/** Split a search's output by its path prefixes ("path:line:" or "path:" lines); unprefixed lines go to the given files. */
function splitSearch(text: string, files: string[], total: number): Map<string, number> {
  const by = new Map<string, number>();
  let seen = 0;
  for (const line of text.split('\n')) {
    const m = /^([^\s:]+\.[\w]+)[:-]\d*[:-]?/.exec(line);
    const k = m ? keyOf(m[1]) : files.length ? keyOf(files[0]) : '(search)';
    by.set(k, (by.get(k) ?? 0) + line.length + 1);
    seen += line.length + 1;
  }
  // The clipped remainder is spread like the part that was kept.
  const scale = seen ? total / seen : 0;
  for (const [k, v] of by) by.set(k, v * scale);
  return by;
}

type Builder = { id: string; name: string; task: string; project: string; reads: number; byFile: Map<string, { chars: number; whole: number; range: number; search: number }>; used: Set<string> };

const agents = all(
  `SELECT a.id, a.name, a.task_id, a.project_id, p.path FROM agents a JOIN projects p ON p.id = a.project_id
   WHERE a.role_id = 'builder' AND a.per_task = 1 AND a.status = 'closed' AND a.task_id IS NOT NULL
     AND (SELECT count(*) FROM events e WHERE e.agent_id = a.id AND e.kind = 'tool') >= 10
   ORDER BY a.updated_at DESC LIMIT ?`,
  N,
);

const builders: Builder[] = [];
for (const a of agents) {
  const evs = all(`SELECT kind, data FROM events WHERE agent_id = ? AND kind IN ('tool', 'tool_result', 'text', 'result') ORDER BY id`, a.id);
  const results = new Map<string, string>();
  for (const e of evs) if (e.kind === 'tool_result') results.set(parse(e.data).id, String(parse(e.data).text ?? ''));
  const b: Builder = { id: a.id, name: a.name, task: a.task_id, project: a.project_id, reads: 0, byFile: new Map(), used: new Set() };
  const cited: string[] = [];
  const add = (file: string, mode: Mode, chars: number) => {
    const k = file.startsWith('/tmp/') ? `tmp/${baseOf(file)}` : file.includes('/') || file.includes('.') ? keyOf(file) : file;
    const f = b.byFile.get(k) ?? { chars: 0, whole: 0, range: 0, search: 0 };
    f.chars += chars;
    f[mode] += chars;
    b.byFile.set(k, f);
  };
  for (const e of evs) {
    const d = parse(e.data);
    if (e.kind === 'text' || e.kind === 'result') {
      cited.push(String(d.text ?? d.result ?? e.data));
      continue;
    }
    if (e.kind !== 'tool' || d.sub) continue;
    const input = toolInput(String(d.input ?? '{}'));
    const out = results.get(d.id) ?? '';
    const len = fullLen(out);
    const name = String(d.name);
    if (name === 'Read' && input.file_path) {
      b.reads++;
      add(input.file_path, input.offset || input.limit ? 'range' : 'whole', len);
    } else if (name === 'Grep') {
      b.reads++;
      for (const [k, v] of splitSearch(out, input.path ? [input.path] : [], len)) add(k, 'search', v);
    } else if (name === 'Edit' || name === 'Write' || name === 'NotebookEdit' || name === 'MultiEdit') {
      if (input.file_path || input.notebook_path) b.used.add(keyOf(input.file_path ?? input.notebook_path));
    } else if (name === 'Bash' && input.command) {
      const cmd = String(input.command);
      for (const w of bashWrites(cmd)) b.used.add(keyOf(w));
      if (/\bgit\s+commit\b/.test(cmd)) cited.push(cmd);
      const { reads, other } = bashReads(cmd);
      if (!reads.length) continue;
      b.reads++;
      const share = len / (reads.length + other);
      for (const r of reads) {
        if (r.mode === 'search' && (r.files.length !== 1 || /\n[^\s:]+\.\w+:\d+:/.test(out))) for (const [k, v] of splitSearch(out, r.files, share)) add(k, 'search', v);
        else if (r.files.length) for (const f of r.files) add(f, r.mode, share / r.files.length);
        else add('(search)', 'search', share);
      }
    } else if (name.startsWith('mcp__helm__') || name === 'Agent') cited.push(String(d.input ?? ''));
  }
  // The task's commits in its project's repository.
  if (a.path && existsSync(join(a.path, '.git'))) {
    try {
      const log = execFileSync('git', ['-C', a.path, 'log', '--all', `--grep=${a.task_id}`, '--name-only', '--format=%B'], { encoding: 'utf8', maxBuffer: 1 << 26 });
      for (const line of log.split('\n')) if (/^[\w./-]+\.\w+$/.test(line.trim())) b.used.add(keyOf(line.trim()));
      cited.push(log);
    } catch {}
  }
  const said = cited.join('\n');
  for (const k of b.byFile.keys()) if (!b.used.has(k) && k.includes('.') && said.includes(baseOf(k))) b.used.add(k);
  if (arg('--files') === b.id) console.error([...b.byFile].map(([k, f]) => `${b.used.has(k) ? 'U' : '-'} ${k} ${Math.round(f.chars / 4)}`).join('\n'));
  builders.push(b);
}

// ---------------------------------------------------------------------------------------------------- report
const tok = (c: number) => Math.round(c / 4);
const rows = builders.map((b) => {
  const r = { agent: b.id, name: b.name, task: b.task, reads: b.reads, files: 0, used: 0, unused: 0, other: 0, whole: 0, range: 0, search: 0, wholeUnused: 0, rangeUnused: 0, searchUnused: 0 };
  for (const [k, f] of b.byFile) {
    if (notFile(k)) {
      r.other += f.chars;
      continue;
    }
    r.files++;
    const used = b.used.has(k);
    r[used ? 'used' : 'unused'] += f.chars;
    r.whole += f.whole;
    r.range += f.range;
    r.search += f.search;
    if (!used) (r.wholeUnused += f.whole), (r.rangeUnused += f.range), (r.searchUnused += f.search);
  }
  for (const k of ['used', 'unused', 'other', 'whole', 'range', 'search', 'wholeUnused', 'rangeUnused', 'searchUnused'] as const) r[k] = tok(r[k]);
  return r;
});
type Row = (typeof rows)[number];
const sum = (k: keyof Row) => rows.reduce((s, r) => s + Number(r[k]), 0);
const total = sum('used') + sum('unused');
const pct = (n: number, of = total) => (of ? Math.round((100 * n) / of) : 0);
const unusedShare = (r: Row) => (r.used + r.unused ? (100 * r.unused) / (r.used + r.unused) : 0);
const shares = rows.map(unusedShare).sort((a, b) => a - b);
const summary = {
  builders: rows.length,
  fileTokens: total,
  otherTokens: sum('other'),
  unusedPct: pct(sum('unused')),
  medianUnusedPct: Math.round(shares[Math.floor(shares.length / 2)] ?? 0),
  wholePct: pct(sum('whole')),
  rangePct: pct(sum('range')),
  searchPct: pct(sum('search')),
  unusedOfWholePct: pct(sum('wholeUnused'), sum('whole')),
  unusedOfRangePct: pct(sum('rangeUnused'), sum('range')),
  unusedOfSearchPct: pct(sum('searchUnused'), sum('search')),
};
console.log('| builder | task | reads | files | used tok | unused tok | whole | range | search | logs etc. |');
console.log('|---|---|---|---|---|---|---|---|---|---|');
for (const r of rows) console.log(`| ${r.agent} | ${r.task} | ${r.reads} | ${r.files} | ${r.used} | ${r.unused} | ${r.whole} | ${r.range} | ${r.search} | ${r.other} |`);
console.log('\n' + JSON.stringify(summary));
const json = arg('--json');
if (json) writeFileSync(json, JSON.stringify({ summary, rows }, null, 2));
