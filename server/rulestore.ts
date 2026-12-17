import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { all, db, get, now, run } from './db.ts';
import type { Row } from './db.ts';
import { getProject, touchProject } from './store.ts';
import { globToRegExp } from './tilescope.ts';

/**
 * Project rules: a few hard rules of a project's own that Helm enforces in code (the store and the cheap checks, shared
 * with the API; the finish check, which reads the task's diff, is rules.ts).
 *
 * - command: a builder's Bash command matching `pattern` (a case-insensitive regular expression) is refused at the
 *   command gate (hostjobs.ts jobGate) with the rule's message.
 * - path: files matching `paths` (globs, repository-relative) may not be changed: an Edit, Write or NotebookEdit of one is
 *   refused (runtime.ts PreToolUse), and complete_task is refused while the task's diff touches one (shell edits too).
 * - finish: a task whose diff touches `paths` cannot finish without `needs`: a preview (of a kind, or any), a command
 *   run on the task (its text contains it), or a dashboard tile refreshed on the task (its id or title).
 * - gpu, light: the GPU queue's own patterns (hostenforce.ts wantsGpu, hostjobs.ts jobGate). `paths` holds command globs
 *   (`./run-bench *`, `scripts/windows/**`, `ssh *`): a simple command matching a gpu one is a GPU launch here and takes
 *   the GPU lease up front; a command whose every part matches a light one (or is a plain shell step) is never claimed
 *   for up front (no GPU, no heavy slot), though observation still catches it on the GPU. Light wins when both match.
 *   Their count is how often one decided a command.
 *
 * At most MAX_RULES a project; a near duplicate of another rule is refused (merge them). Each refusal is counted, so the
 * user sees in Setup › Rules which rules earn their place.
 */

db.exec(`CREATE TABLE IF NOT EXISTS project_rules (
  project_id TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  pattern TEXT NOT NULL DEFAULT '',
  paths TEXT NOT NULL DEFAULT '[]',
  needs TEXT NOT NULL DEFAULT '',
  need TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  message TEXT NOT NULL DEFAULT '',
  refusals INTEGER NOT NULL DEFAULT 0,
  last_refused_at INTEGER,
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, name)
);
CREATE TABLE IF NOT EXISTS gpu_marks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  task_id TEXT,
  command TEXT NOT NULL,
  at INTEGER NOT NULL,
  caught_at INTEGER,
  caught_name TEXT
);
CREATE INDEX IF NOT EXISTS gpu_marks_project ON gpu_marks (project_id, at);`);

/**
 * gpu_marks: each command an agent marked HELM_RESOURCE=none (it needs no GPU), written at the gate (hostenforce.ts
 * noteNoGpuMark); caught_at is set when a GPU process of it turned up anyway. Setup › Rules lists them.
 */
export const gpuMarks = (projectId: string, limit = 20) =>
  all(
    'SELECT m.id, m.agent_id, a.name AS agent_name, m.task_id, m.command, m.at, m.caught_at, m.caught_name FROM gpu_marks m LEFT JOIN agents a ON a.id = m.agent_id WHERE m.project_id = ? ORDER BY m.at DESC LIMIT ?',
    projectId, limit,
  );

export const RULE_KINDS = ['command', 'path', 'finish', 'gpu', 'light'] as const;
export type RuleKind = (typeof RULE_KINDS)[number];
/** The kinds that are command globs for the GPU queue, not refusals. */
export const QUEUE_KINDS: readonly RuleKind[] = ['gpu', 'light'];
/** What a finish rule requires: a preview (need: its kind, or empty for any), a command run, a tile refreshed. */
export const NEEDS = ['preview', 'command', 'tile'] as const;
export type Need = (typeof NEEDS)[number];
export const MAX_RULES = 8;
const PREVIEW_KINDS = ['image', 'video', 'html', 'markdown', 'text', 'chart', 'pdf', 'link', 'compare', 'guide'];

export type Rule = { name: string; kind: RuleKind; pattern: string; paths: string[]; needs: Need | ''; need: string; reason: string; message: string; refusals: number; last_refused_at: number | null; updated_by: string; updated_at: number };
export type RuleInput = { name: string; kind: string; pattern?: string; paths?: string[]; needs?: string; need?: string; reason?: string; message?: string };

const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const squash = (s: unknown) => String(s ?? '').replace(/\s+/g, ' ').trim();
const asRule = (r: Row): Rule => ({
  name: r.name, kind: r.kind, pattern: r.pattern, paths: JSON.parse(r.paths || '[]'), needs: r.needs, need: r.need, reason: r.reason, message: r.message,
  refusals: Number(r.refusals), last_refused_at: r.last_refused_at == null ? null : Number(r.last_refused_at), updated_by: r.updated_by, updated_at: Number(r.updated_at),
});

export const rules = (projectId: string): Rule[] => all('SELECT * FROM project_rules WHERE project_id = ? ORDER BY kind, name', projectId).map(asRule);
export const rulesOf = (projectId: string, kind: RuleKind): Rule[] => rules(projectId).filter((r) => r.kind === kind);

/** What a finish rule needs, in words. */
export const needText = (r: Pick<Rule, 'needs' | 'need'>): string =>
  r.needs === 'preview' ? `a ${r.need ? `${r.need} ` : ''}preview on the task` : r.needs === 'command' ? `a run of \`${r.need}\` on the task` : `the dashboard tile "${r.need}" refreshed on the task`;

/** One line per rule: what it enforces and why (system prompts, Setup). */
export function ruleLine(r: Rule): string {
  const what =
    r.kind === 'command'
      ? `commands matching /${r.pattern}/ are refused`
      : r.kind === 'path'
        ? `${r.paths.join(', ')} may not be changed`
        : r.kind === 'gpu'
          ? `commands matching ${r.paths.join(', ')} are GPU launches: they take the GPU lease up front`
          : r.kind === 'light'
            ? `commands matching ${r.paths.join(', ')} are never parked for the GPU or heavy slot (a GPU process is still caught)`
            : `a task changing ${r.paths.join(', ')} needs ${needText(r)} to finish`;
  return `${r.name}: ${what}${r.reason ? ` (${r.reason})` : ''}`;
}

const sameSet = (a: string[], b: string[]) => a.length === b.length && [...a].sort().every((x, i) => x === [...b].sort()[i]);

/**
 * Declare or replace a rule (the director's set_rule, or the user in Setup). Refused: past the cap, a near duplicate of
 * another rule (the same pattern; a path guarded twice; a finish rule over the same paths: merge them), bad input.
 */
export function saveRule(projectId: string, input: RuleInput, by: string): { rule: Rule } | { error: string } {
  const name = String(input.name ?? '').trim().toLowerCase();
  if (!NAME.test(name)) return { error: 'A rule name is lower-case letters, digits and dashes, up to 40 (e.g. "no-lockfile-edits").' };
  if (!(RULE_KINDS as readonly string[]).includes(input.kind)) return { error: `kind is ${RULE_KINDS.join(', ')}.` };
  const kind = input.kind as RuleKind;
  const queue = QUEUE_KINDS.includes(kind);
  const reason = squash(input.reason).slice(0, 200);
  const message = squash(input.message).slice(0, 300);
  if (!reason) return { error: queue ? 'Give the reason: why these commands are (or are not) GPU work, in one line.' : 'Give the reason: the repeated mistake this rule stops, in one line.' };
  if (!message && !queue) return { error: 'Give the message: what an agent refused by it should do instead, in one line.' };
  let pattern = '';
  let paths: string[] = [];
  let needs = '';
  let need = '';
  if (kind === 'command') {
    pattern = String(input.pattern ?? '').trim();
    if (!pattern || pattern.length > 300) return { error: 'A command rule needs a pattern (a regular expression, up to 300 characters).' };
    try {
      if (new RegExp(pattern, 'i').test('')) return { error: 'The pattern matches every command: make it specific.' };
    } catch {
      return { error: 'pattern is not a valid regular expression.' };
    }
  } else if (queue) {
    paths = [...new Set((input.paths ?? []).map((p) => squash(p)).filter(Boolean))];
    if (!paths.length || paths.length > 10) return { error: 'Give paths: 1 to 10 command globs (e.g. "./target/release/bench *", "scripts/windows/**", "ssh *").' };
    for (const p of paths) if (/^[*?\s]+$/.test(p) || p.length > 200) return { error: `paths: "${p}" must name a program or script, narrower than every command.` };
  } else {
    paths = [...new Set((input.paths ?? []).map((p) => String(p).trim().replace(/^\.\//, '').replace(/\/+$/, '')).filter(Boolean))];
    if (!paths.length || paths.length > 10) return { error: 'Give paths: 1 to 10 repository-relative globs (e.g. "package-lock.json", "assets/**/*.png").' };
    for (const p of paths) if (p.startsWith('/') || p.split('/').includes('..') || /^\*\*?$/.test(p) || p.length > 200) return { error: `paths: "${p}" must be a glob inside the repository, narrower than everything.` };
  }
  if (kind === 'finish') {
    needs = String(input.needs ?? '').trim();
    if (!(NEEDS as readonly string[]).includes(needs)) return { error: 'A finish rule needs needs: preview, command or tile.' };
    need = squash(input.need).slice(0, 200);
    if (needs === 'preview' && need && !PREVIEW_KINDS.includes(need)) return { error: `need: a preview kind (${PREVIEW_KINDS.join(', ')}), or empty for any.` };
    if (needs !== 'preview' && !need) return { error: needs === 'command' ? 'need: the command that must run on the task.' : 'need: the tile (its id or title).' };
  }
  const others = rules(projectId).filter((r) => r.name !== name);
  const same =
    kind === 'command'
      ? others.find((r) => r.kind === 'command' && r.pattern.toLowerCase() === pattern.toLowerCase())
      : kind === 'path'
        ? others.find((r) => r.kind === 'path' && r.paths.some((p) => paths.includes(p)))
        : queue
          ? others.find((r) => QUEUE_KINDS.includes(r.kind) && r.paths.some((p) => paths.includes(p)))
          : others.find((r) => r.kind === 'finish' && (sameSet(r.paths, paths) || (r.needs === needs && r.need.toLowerCase() === need.toLowerCase() && r.paths.some((p) => paths.includes(p)))));
  if (same) return { error: `Too close to the rule "${same.name}" (${ruleLine(same)}). Merge into it: set_rule name "${same.name}".` };
  if (others.length >= MAX_RULES) return { error: `A project keeps at most ${MAX_RULES} rules (${others.map((r) => r.name).join(', ')}). Merge into one of them or remove one first.` };
  const prev = get('SELECT refusals, last_refused_at FROM project_rules WHERE project_id = ? AND name = ?', projectId, name);
  run(
    'INSERT OR REPLACE INTO project_rules (project_id, name, kind, pattern, paths, needs, need, reason, message, refusals, last_refused_at, updated_by, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
    projectId, name, kind, pattern, JSON.stringify(paths), needs, need, reason, message, Number(prev?.refusals ?? 0), prev?.last_refused_at ?? null, by, now(),
  );
  touchProject(projectId);
  return { rule: asRule(get('SELECT * FROM project_rules WHERE project_id = ? AND name = ?', projectId, name)!) };
}

export function removeRule(projectId: string, name: string): boolean {
  const n = run('DELETE FROM project_rules WHERE project_id = ? AND name = ?', projectId, String(name ?? '').trim().toLowerCase()).changes;
  if (n) touchProject(projectId);
  return !!n;
}

/** A refusal by a rule: counted, and the text the agent sees (names the rule, what to do instead). */
export function refuse(projectId: string, r: Rule, what: string): string {
  run('UPDATE project_rules SET refusals = refusals + 1, last_refused_at = ? WHERE project_id = ? AND name = ?', now(), projectId, r.name);
  touchProject(projectId);
  return `Refused by the project rule "${r.name}": ${what}. ${r.message}${r.reason ? ` (Why: ${r.reason}.)` : ''}`;
}

/** A command a command rule refuses: the text to show, or null. Counted. */
export function commandRuleGate(projectId: string, command: string): string | null {
  const c = squash(command);
  for (const r of rulesOf(projectId, 'command')) {
    let hit = false;
    try {
      hit = new RegExp(r.pattern, 'i').test(c);
    } catch {}
    if (hit) return refuse(projectId, r, 'this command matches it');
  }
  return null;
}

/** The first path rule guarding a repository-relative file, or null. */
export function pathRuleFor(projectId: string, file: string): Rule | null {
  const f = file.replace(/^\.\//, '');
  return rulesOf(projectId, 'path').find((r) => r.paths.some((g) => globToRegExp(g).test(f))) ?? null;
}

/** A file's path relative to the git checkout holding it (the project folder or a worktree), or null outside one. */
export function repoRelative(projectPath: string, file: string, cwd?: string): string | null {
  const abs = isAbsolute(file) ? file : resolve(cwd || projectPath, file);
  const inProject = relative(projectPath, abs);
  if (inProject && !inProject.startsWith('..') && !isAbsolute(inProject)) return inProject;
  let dir = dirname(abs);
  while (!existsSync(dir) && dir !== dirname(dir)) dir = dirname(dir);
  try {
    const top = execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { timeout: 3000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const rel = relative(top, abs);
    return rel && !rel.startsWith('..') ? rel : null;
  } catch {
    return null;
  }
}

/** An Edit, Write or NotebookEdit of a file a path rule guards: the text to show, or null. Counted. */
export function editRuleGate(projectId: string, input: Row, cwd?: string): string | null {
  if (!rulesOf(projectId, 'path').length) return null;
  const file = String(input.file_path ?? input.notebook_path ?? '');
  const project = getProject(projectId);
  if (!file || !project) return null;
  const rel = repoRelative(project.path, file, cwd);
  const r = rel ? pathRuleFor(projectId, rel) : null;
  return r ? refuse(projectId, r, `${rel} may not be changed`) : null;
}

/** The rules as one line each, for agents' system prompts ('' when none). Managers also learn of set_rule. */
export function rulesPrompt(projectId: string, manager: boolean): string {
  const rs = rules(projectId);
  const intro = manager
    ? `# Project rules\nHelm enforces these in code (set_rule; at most ${MAX_RULES}; add one only after a repeated mistake, and merge rather than add):`
    : '# Project rules\nHelm enforces these in code and refuses what breaks them:';
  if (!rs.length) return manager ? `# Project rules\nNone yet. After a mistake repeats, set_rule makes Helm refuse it in code (a command, a path, or a finish without something).` : '';
  return `${intro}\n${rs.map((r) => `- ${ruleLine(r)}`).join('\n')}`;
}

// ---------- the GPU queue's patterns ----------

/** A command glob: `**` any characters, `*` any but `/`, `?` one; it matches from the start and may stop before a space. */
export function commandGlob(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*' && glob[i + 1] === '*') {
      re += '.*';
      i++;
    } else if (ch === '*') re += '[^/]*';
    else if (ch === '?') re += '[^/]';
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}(?: .*)?$`, 'i');
}

/** Interpreters a script is named after: `bash scripts/x.sh` matches `scripts/**` too. */
const INTERPRETERS = new Set('bash sh zsh dash python python3 node deno bun perl ruby npx tsx'.split(' '));

/** Whether a command glob matches a simple command (its program and arguments, a leading ./ dropped from each). */
export function globMatchesCommand(glob: string, program: string, args: string[]): boolean {
  const strip = (w: string) => w.replace(/^\.\//, '');
  const re = commandGlob(strip(glob.trim()));
  if (re.test([program, ...args].map(strip).join(' '))) return true;
  if (!INTERPRETERS.has(program.split('/').pop() ?? program)) return false;
  const rest = args.slice(Math.max(0, args.findIndex((a) => !a.startsWith('-'))));
  return rest.length > 0 && !rest[0].startsWith('-') && re.test(rest.map(strip).join(' '));
}

/** The gpu or light rule deciding one simple command (light first), or null. */
export function queueRuleFor(projectId: string, program: string, args: string[]): Rule | null {
  const rs = rules(projectId).filter((r) => QUEUE_KINDS.includes(r.kind));
  const hit = (k: RuleKind) => rs.find((r) => r.kind === k && r.paths.some((g) => globMatchesCommand(g, program, args)));
  return hit('light') ?? hit('gpu') ?? null;
}

/** A gpu or light rule decided a command: counted, so Setup shows which patterns earn their place. */
export function queueRuleApplied(projectId: string, r: Rule) {
  run('UPDATE project_rules SET refusals = refusals + 1, last_refused_at = ? WHERE project_id = ? AND name = ?', now(), projectId, r.name);
  touchProject(projectId);
}
