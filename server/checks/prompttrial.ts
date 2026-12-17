// Prompt trial: today's builder system prompt against a much shorter one (prompttrial/short.ts), on real past tasks,
// with real builders. Nothing changes for live agents: every run is a scratch Helm on a backup of the database, its
// project pointed at a clone of the repository at the task's base commit.
//
//   node server/checks/prompttrial.ts [--db ~/.helm/helm.db] [--project <id>] [--tasks 12] [--only id,id] [--pairs-at-once 2]
//       [--cap 25000000] [--arm-cap 4000000] [--minutes 60] [--out ~/.cache/helm-prompttrial] [--no-early] [--select-only]
//
// The rule for tasks (no hand-picking): finished Skilled tasks of the project (Helm itself by default) whose check is
// `npm test` with nothing beyond it (no UI shots, scratch runs, charts, previews, real data or other hosts), naming only
// local files in touches, with commits naming the task on the main line changing 20 to 800 lines; the most recently
// finished first. The base commit is the parent of the first such commit.
//
// Each task runs as a pair, both arms at once: same model (the task's tier), same brief, same base. Afterwards the
// harness runs `npm test` on what the arm left on the main line of its clone (or its task branch if it never merged) and
// compares the files it changed with the task's touches. Results go to <out>/<date>/: one JSON per arm, results.json,
// report.md and chart.json. A run already recorded there is not repeated, so rerunning the command resumes.
//
// Spend: counted tokens (new input + cache writes + output, as Helm counts them) are summed after each pair; no new
// pair starts past --cap. With --early (the default), after four pairs it stops if they already answer it (see early()).
import '../testenv.ts';
import { SCRATCH } from '../testenv.ts';
import { DatabaseSync, backup } from 'node:sqlite';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, symlinkSync, copyFileSync, rmSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { ARM_VAR, stopArm, trackArm } from './prompttrial/stop.ts';

const arg = (k: string) => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const flag = (k: string) => process.argv.includes(k);
const REPO = resolve(import.meta.dirname, '../..');
const SRC_DB = arg('--db') ?? join(homedir(), '.helm', 'helm.db');
const N = Number(arg('--tasks') ?? 12);
const AT_ONCE = Number(arg('--pairs-at-once') ?? 2);
const CAP = Number(arg('--cap') ?? 25e6);
const ARM_CAP = Number(arg('--arm-cap') ?? 4e6);
const MINUTES = Number(arg('--minutes') ?? 60);
const OUT = arg('--out-dir') ?? join(arg('--out') ?? join(homedir(), '.cache', 'helm-prompttrial'), arg('--run') ?? new Date().toISOString().slice(0, 10));
const CLAUDE = arg('--claude') ?? execFileSync('bash', ['-c', 'command -v claude'], { encoding: 'utf8' }).trim();
mkdirSync(OUT, { recursive: true });
const sh = (cmd: string, cwd = REPO, timeout = 600_000) => execFileSync('bash', ['-c', cmd], { cwd, encoding: 'utf8', timeout, maxBuffer: 64 << 20, env: cleanEnv() }).trim();
const git = (args: string, cwd = REPO) => sh(`git ${args}`, cwd);
const log = (s: string) => console.log(`[${new Date().toLocaleTimeString()}] ${s}`);

/** No Claude Code session, Helm or test variables leak into the arms: they are a fresh Helm's builders. */
function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(HELM_|CLAUDE|AI_AGENT|NODE_ENV)/.test(k)) env[k] = v;
  return env;
}

// ---------------------------------------------------------------------------------------------------- the database
const BASE_DB = join(OUT, 'base.db');
if (!existsSync(BASE_DB)) {
  const from = new DatabaseSync(SRC_DB, { readOnly: true });
  await backup(from, BASE_DB);
  from.close();
}
const db = new DatabaseSync(BASE_DB, { readOnly: true });
type R = Record<string, any>;
const all = (sql: string, ...p: any[]) => db.prepare(sql).all(...p) as R[];
// Default: the project whose folder is the main checkout of this repository.
const MAIN = resolve(sh("git rev-parse --path-format=absolute --git-common-dir"), "..");
const projectId = arg("--project") ?? String(all("SELECT id, path FROM projects").find((p) => resolve(String(p.path)) === MAIN)?.id ?? "");
if (!projectId) throw new Error('--project <id> is required (no project has this repository as its folder)');
const projectPath = String(all('SELECT path FROM projects WHERE id = ?', projectId)[0].path);

// ---------------------------------------------------------------------------------------------------- the tasks
const NOT_LOCAL = /helm-ui-check|scratch|screenshot|shots|preview|chart|real |copy of live|live data|\bon (zai|zgamer|zbook)|nix build|check\.sh|ui-skill/i;
type Pick = { id: string; title: string; base: string; final: string; lines: number; files: string[]; touches: string[]; finished: string };
function pick(): { picked: Pick[]; skipped: R[] } {
  const only = arg('--only')?.split(',');
  const rows = all(
    "SELECT * FROM tasks WHERE project_id = ? AND kind = 'task' AND state = 'done' AND tier = 'skilled' AND check_how LIKE 'npm test%' ORDER BY finished_at DESC",
    projectId,
  ).filter((t) => !only || only.includes(t.id));
  const picked: Pick[] = [];
  const skipped: R[] = [];
  for (const t of rows) {
    if (picked.length >= (only ? only.length : N)) break;
    const why = (() => {
      // The first clause names the tests (what they assert may mention anything); a later one is a further step.
      const [first, ...rest] = String(t.check_how).split(/;|\.\s|, then | and then /);
      if (/helm-ui-check|\bon (zai|zgamer|zbook)/i.test(first) || rest.some((c) => NOT_LOCAL.test(c))) return "check needs more than npm test";
      const touches = parseTouches(t.touches);
      if (!touches.length || touches.some((p) => /^[\w.-]+:/.test(p))) return 'touches empty or on another host';
      if (touches.some((p) => p.includes('prompttrial'))) return 'this trial';
      const commits = git(`log master --first-parent --format=%H --grep=${t.id}`, projectPath).split('\n').filter(Boolean);
      if (!commits.length) return 'no commit names it';
      const base = git(`rev-parse ${commits.at(-1)}^`, projectPath);
      const final = commits[0];
      const stat = git(`diff --numstat ${base} ${final}`, projectPath).split('\n').filter(Boolean);
      const lines = stat.reduce((n, l) => n + (Number(l.split('\t')[0]) || 0) + (Number(l.split('\t')[1]) || 0), 0);
      if (lines < 20 || lines > 800) return `diff of ${lines} lines`;
      picked.push({ id: t.id, title: t.title, base, final, lines, files: stat.map((l) => l.split('\t')[2]), touches, finished: String(t.finished_at) });
      return null;
    })();
    if (why) skipped.push({ id: t.id, title: t.title, why });
  }
  return { picked, skipped };
}
function parseTouches(s: unknown): string[] {
  try {
    const v = JSON.parse(String(s ?? '[]'));
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}
const globRe = (g: string) => new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\/?/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*') + '$');
const inside = (file: string, touches: string[]) => touches.some((g) => globRe(g).test(file) || file === g);

// ---------------------------------------------------------------------------------------------------- the patched code
// The arms run today's Helm from a copy of this checkout with two changes, both behind trial-only variables:
// structure.ts gives a fresh builder the short prompt under HELM_TRIAL_SHORT, and runtime.ts keeps messages to the
// director from starting it under HELM_TRIAL (the arm logs them and answers questions itself).
function patchedCode(): string {
  const code = join(OUT, 'code');
  if (existsSync(join(code, '.patched'))) return code;
  rmSync(code, { recursive: true, force: true });
  mkdirSync(code, { recursive: true });
  sh(`git ls-files -z --cached --others --exclude-standard | tar --null -T - -cf - | tar -xf - -C ${JSON.stringify(code)}`);
  symlinkSync(join(MAIN, "node_modules"), join(code, "node_modules"));
  const st = join(code, 'server/structure.ts');
  let s = readFileSync(st, 'utf8');
  if (!s.includes('export function buildSystemPrompt(')) throw new Error('structure.ts: buildSystemPrompt not found');
  s = s.replace('export function buildSystemPrompt(', 'function fullSystemPrompt(');
  s += `
import { shortBuilderPrompt as trialShort } from './checks/prompttrial/short.ts';
export function buildSystemPrompt(project: Row, structure: Structure, role: Role, agent: Row, parent: Row | undefined, hosts = '', knowledge: string | null = null): string {
  if (process.env.HELM_TRIAL_SHORT === '1' && role.id === 'builder' && parent && Number(agent.per_task)) return trialShort(project, agent, parent, knowledge && knowledge.length < 400 ? knowledge : null);
  return fullSystemPrompt(project, structure, role, agent, parent, hosts, knowledge);
}
`;
  writeFileSync(st, s);
  const rt = join(code, 'server/runtime.ts');
  let r = readFileSync(rt, 'utf8');
  const sig = /export async function sendToAgent\([^\n]*\{\n/;
  if (!sig.test(r)) throw new Error('runtime.ts: sendToAgent not found');
  r = r.replace(sig, (m) => `${m}  if (process.env.HELM_TRIAL === '1' && !getAgent(agentId)?.parent_id) return void (globalThis as any).__trialDirector?.(agentId, text, from);\n`);
  writeFileSync(rt, r);
  writeFileSync(join(code, '.patched'), new Date().toISOString());
  return code;
}

// ---------------------------------------------------------------------------------------------------- one arm
async function runArm(code: string, p: Pick, arm: 'today' | 'short'): Promise<R> {
  const dir = join(OUT, p.id, arm);
  const resFile = join(dir, 'result.json');
  if (existsSync(resFile)) return JSON.parse(readFileSync(resFile, 'utf8'));
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const repo = join(dir, 'repo');
  // A clone of its own: the builder's merges land on the clone's master, never on this repository's.
  git(`clone -q --local --no-checkout ${JSON.stringify(projectPath)} ${JSON.stringify(repo)}`);
  git(`checkout -q -B master ${p.base}`, repo);
  git('remote remove origin', repo);
  sh(`git branch | grep -v '^\\*' | xargs -r git branch -q -D`, repo);
  symlinkSync(join(projectPath, 'node_modules'), join(repo, 'node_modules'));
  for (const f of ['CLAUDE.local.md']) if (existsSync(join(projectPath, f))) copyFileSync(join(projectPath, f), join(repo, f));
  const realMaster = git('rev-parse master', projectPath);
  const t0 = Date.now();
  const armOut = join(dir, 'arm.json');
  const marker = `${process.pid}-${p.id}-${arm}`;
  await new Promise<void>((done) => {
    const child = spawn(process.execPath, [join(code, 'server/checks/prompttrial/arm.ts'), '--db', BASE_DB, '--task', p.id, '--repo', repo, '--arm', arm, '--out', armOut, '--claude', CLAUDE, '--minutes', String(MINUTES), '--cap', String(ARM_CAP)], {
      cwd: code,
      // Its own process group and a marker its builders and their scratch Helms inherit: nothing it starts outlives it
      // or the trial (prompttrial/stop.ts).
      env: { ...cleanEnv(), [ARM_VAR]: marker },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    trackArm(marker, child.pid!);
    // At its exit, what it left goes (they may hold its output pipes open, so close would never come).
    child.on('exit', () => stopArm(marker, child.pid));
    const logFile = join(dir, 'arm.log');
    const chunks: Buffer[] = [];
    child.stdout.on('data', (b) => chunks.push(b));
    child.stderr.on('data', (b) => chunks.push(b));
    child.on('close', () => {
      writeFileSync(logFile, Buffer.concat(chunks));
      done();
    });
  });
  // Other builders merge here meanwhile: only a commit naming this task since the start would be the arm escaping its clone.
  if (git(`log ${realMaster}..master --format=%h --grep=${p.id}`, projectPath)) throw new Error(`${p.id} ${arm}: a commit naming the task reached this repository during the run; stopping`);
  const res: R = existsSync(armOut) ? JSON.parse(readFileSync(armOut, 'utf8')) : { task: p.id, arm, outcome: 'crashed', tokens: { counted: 0, new: 0, writes: 0, rereads: 0, out: 0 }, helm: {} };
  // What it left: the main line if it merged, else its newest branch with work beyond the base.
  let final = git('rev-parse master', repo);
  let merged = final !== p.base;
  if (!merged) {
    const tips = git(`for-each-ref --format='%(objectname)' refs/heads`, repo).split('\n').filter((h) => h && h !== p.base);
    if (tips.length) final = tips[0];
  }
  const files = final === p.base ? [] : git(`diff --name-only ${p.base} ${final}`, repo).split('\n').filter(Boolean);
  const dirty = git('status --porcelain', repo).split('\n').filter((l) => l && !l.endsWith('node_modules') && !l.includes('CLAUDE.local.md'));
  // The check, run by the harness on what it left (in a detached worktree of the clone).
  // It passes when it fails no test the task's own finished code (the reference) does not also fail here: some tests
  // fail in this environment whatever the change.
  let check: R = { passed: false, ran: false, failing: [] };
  if (final !== p.base) {
    const failing = npmTestFailing(repo, final, join(dir, 'check.log'));
    const ref = reference(p);
    const extra = failing.filter((f) => !ref.includes(f));
    check = { passed: !extra.length, ran: true, failing, extra, reference: ref };
    // Its commits, kept for a later look (the clone itself is removed below).
    sh(`git bundle create ${JSON.stringify(join(dir, 'work.bundle'))} ${p.base}..${final} 2>/dev/null || true`, repo);
  }
  Object.assign(res, {
    merged,
    final,
    files,
    outsideTouches: files.filter((f) => !inside(f, p.touches)),
    uncommitted: dirty.length,
    check,
    passed: res.outcome === 'done' && check.passed,
    harnessMs: Date.now() - t0,
  });
  writeFileSync(resFile, JSON.stringify(res, null, 1));
  // Every arm run is spent, kept or rerun: the ledger the report totals.
  appendFileSync(join(OUT, "spent.jsonl"), JSON.stringify({ at: new Date().toISOString(), task: p.id, arm, counted: Number(res.tokens?.counted ?? 0) }) + "\n");
  // The clone is not needed once scored (its commits are summarised in result.json); the arm's transcript lives on in arm.log.
  rmSync(repo, { recursive: true, force: true });
  return res;
}

/** `npm test` at a commit of a repository, in a detached worktree: the names of the failing tests (none when green). */
function npmTestFailing(repo: string, commit: string, logFile: string): string[] {
  const wt = `${logFile}.wt`;
  rmSync(wt, { recursive: true, force: true });
  git(`worktree add -q --detach ${JSON.stringify(wt)} ${commit}`, repo);
  symlinkSync(join(projectPath, 'node_modules'), join(wt, 'node_modules'));
  let out = '';
  try {
    out = sh('npm test 2>&1', wt, 900_000);
  } catch (e) {
    out = String((e as any).stdout ?? e);
  }
  writeFileSync(logFile, out);
  git(`worktree remove --force ${JSON.stringify(wt)}`, repo);
  const names = [...out.matchAll(/^\s*✖ (.+?)(?: \([\d.]+ms\))?$/gm)].map((m) => m[1]).filter((n) => n !== 'failing tests:');
  if (!names.length && !/ℹ fail 0/.test(out)) return ['(npm test did not finish)'];
  return [...new Set(names)];
}

/** The failing tests of the task's own finished code, run once per task. */
function reference(p: Pick): string[] {
  const f = join(OUT, p.id, 'reference.json');
  if (existsSync(f)) return JSON.parse(readFileSync(f, 'utf8'));
  mkdirSync(join(OUT, p.id), { recursive: true });
  const failing = npmTestFailing(projectPath, p.final, join(OUT, p.id, 'reference.log'));
  writeFileSync(f, JSON.stringify(failing));
  return failing;
}

// ---------------------------------------------------------------------------------------------------- the trial
const { picked, skipped } = pick();
writeFileSync(join(OUT, 'tasks.json'), JSON.stringify({ rule: 'see the head of server/checks/prompttrial.ts', picked, skipped }, null, 1));
log(`picked ${picked.length} task(s): ${picked.map((p) => p.id).join(', ')}`);
if (flag('--select-only')) process.exit(0);
const code = patchedCode();
const pairs: { p: Pick; today: R; short: R }[] = [];
let spent = 0;
const early = () => {
  if (flag('--no-early') || pairs.length < 4) return null;
  const pass = (arm: 'today' | 'short') => pairs.filter((x) => x[arm].passed).length;
  const tok = (arm: 'today' | 'short') => pairs.reduce((n, x) => n + Number(x[arm].tokens?.counted ?? 0), 0);
  if (pass('short') <= pass('today') - 2) return 'the short prompt failed two or more tasks today\'s passed';
  if (pass('short') >= pass('today') && tok('short') <= 0.6 * tok('today')) return 'the short prompt passed as many and cost 40% less';
  if (pass('short') >= pass('today') && tok('short') >= 1.1 * tok('today')) return 'the short prompt passed as many but cost more';
  return null;
};
let stopWhy = '';
for (let i = 0; i < picked.length; i += AT_ONCE) {
  if (spent >= CAP) {
    stopWhy = `the cap of ${(CAP / 1e6).toFixed(0)}M counted tokens was reached`;
    break;
  }
  const why = early();
  if (why) {
    stopWhy = `stopped after ${pairs.length} pairs: ${why}`;
    break;
  }
  const batch = picked.slice(i, i + AT_ONCE);
  log(`running ${batch.map((p) => p.id).join(', ')} (spent so far ${(spent / 1e6).toFixed(2)}M)`);
  const done = await Promise.all(batch.map(async (p) => {
    const [today, short] = await Promise.all([runArm(code, p, 'today'), runArm(code, p, 'short')]);
    return { p, today, short };
  }));
  for (const d of done) {
    pairs.push(d);
    spent += Number(d.today.tokens?.counted ?? 0) + Number(d.short.tokens?.counted ?? 0);
    log(`${d.p.id}: today ${d.today.outcome}/${d.today.passed ? 'pass' : 'fail'} ${(d.today.tokens.counted / 1e6).toFixed(2)}M; short ${d.short.outcome}/${d.short.passed ? 'pass' : 'fail'} ${(d.short.tokens.counted / 1e6).toFixed(2)}M`);
  }
  writeFileSync(join(OUT, 'results.json'), JSON.stringify({ spent, stopWhy, pairs }, null, 1));
}
writeFileSync(join(OUT, 'results.json'), JSON.stringify({ spent, stopWhy, pairs }, null, 1));
const { report } = await import('./prompttrial/report.ts');
const ledger = existsSync(join(OUT, "spent.jsonl")) ? readFileSync(join(OUT, "spent.jsonl"), "utf8").split("\n").filter(Boolean).reduce((n, l) => n + Number(JSON.parse(l).counted || 0), 0) : spent;
const { md, chart } = report({ spent: Math.max(ledger, spent), kept: spent, stopWhy, pairs, skipped, armCap: ARM_CAP });
writeFileSync(join(OUT, 'report.md'), md);
writeFileSync(join(OUT, 'chart.json'), JSON.stringify(chart));
console.log(md);
log(`report: ${join(OUT, 'report.md')}; chart: ${join(OUT, 'chart.json')}; scratch ${SCRATCH} is removed on exit`);
process.exit(0);
