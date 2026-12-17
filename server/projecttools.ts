import { all, get, newId, now, run, tx } from './db.ts';
import type { Row } from './db.ts';
import { getProject, touchProject } from './store.ts';
import { checkDanger } from './danger.ts';
import { dangerContext } from './triage.ts';

/**
 * A project's tools (Spec: Project tools): what the project built for repeated use, as cards anyone can add, reference
 * and run. A card says what the tool is for, when to use it (one line), how it runs (kind "command": a command, folder,
 * host and duration; kind "guided": steps for an agent), what it produces, the task that built it, and its runs. Not the
 * Toolbox (toolbox.ts: installed tools, skills and MCP servers): in UI text these are the project's "Tools".
 *
 * Running one (projecttoolsrun.ts) files a Scheduled Routine task from the card; the card shows that run and the latest
 * preview its task posted. Tables are read by both processes (the runner's tools and prompts, the web service's API): a
 * change to what they mean bumps SKEW_EPOCH (skew.ts).
 */

export const NAME_MAX = 60;
export const LINE_MAX = 200;
export const PURPOSE_MAX = 400;
export const COMMAND_MAX = 2000;
export const STEPS_MAX = 3000;
export const TOPIC_MAX = 300;
export const OUTPUTS_MAX = 10;
/** The director's prompt lists at most this many tools, within PROMPT_CHARS. */
export const PROMPT_TOOLS = 40;
export const PROMPT_CHARS = 3000;
/** A builder's brief lists at most this many matching tools. */
export const BRIEF_TOOLS = 5;

export type Who = { name: string; agentId: string | null; threadId?: string | null };
export const USER_WHO: Who = { name: 'You', agentId: null };

export type ToolKind = 'command' | 'guided';
export type ProjectTool = {
  id: string;
  project_id: string;
  name: string;
  purpose: string;
  when_to_use: string;
  kind: ToolKind;
  command: string;
  folder: string;
  host: string;
  duration: string;
  steps: string;
  produces: string;
  /** kind command: the files a run writes (relative to its folder, one per line), posted as previews. */
  outputs: string;
  task_id: string | null;
  created_at: number;
  updated_at: number;
};
/**
 * A run. kind 'task': the Scheduled Routine task it filed (task_id). kind 'command': Helm ran the command itself
 * (projecttoolsjob.ts), task_id being the task it ran inside or ''; status starting, queued, running, done or failed, with
 * its error and, while it runs, the job's progress.
 */
export type ToolRun = {
  id: number; tool_id: string; kind: 'task' | 'command'; task_id: string; topic: string; who: string; at: number; task_title: string | null; task_state: string | null;
  status: string; error: string; finished_at: number | null; job: { progress_n: number | null; progress_total: number | null; step: string | null; host: string | null } | null;
  preview: { id: string; title: string; kind: string; at: number } | null;
};
export type ToolEvent = { ts: number; who: string; action: string; detail: string };

const clean = (s: string) => s.replace(/\s+/g, ' ').trim();

export function toolOf(r: Row): ProjectTool {
  return {
    id: r.id, project_id: r.project_id, name: r.name, purpose: r.purpose, when_to_use: r.when_to_use, kind: r.kind === 'guided' ? 'guided' : 'command',
    command: r.command, folder: r.folder, host: r.host, duration: r.duration, steps: r.steps, produces: r.produces, outputs: r.outputs ?? '', task_id: r.task_id ?? null,
    created_at: r.created_at, updated_at: r.updated_at,
  };
}

export function getProjectTool(id: string): ProjectTool | undefined {
  const r = get('SELECT * FROM project_tools WHERE id = ?', id);
  return r ? toolOf(r) : undefined;
}

/** The tool an id or name (any case) names in this project. */
export function resolveProjectTool(projectId: string, wording: string): ProjectTool | undefined {
  const w = wording.trim().replace(/^\[\[([^\]|]+)(?:\|[^\]]*)?\]\]$/, '$1');
  const r = /^tool_[0-9a-f]{10}$/.test(w)
    ? get('SELECT * FROM project_tools WHERE id = ? AND project_id = ?', w, projectId)
    : get('SELECT * FROM project_tools WHERE project_id = ? AND name = ? COLLATE NOCASE', projectId, clean(w));
  return r ? toolOf(r) : undefined;
}

/** Every tool of a project, by name. */
export function listProjectTools(projectId: string): ProjectTool[] {
  return all('SELECT * FROM project_tools WHERE project_id = ? ORDER BY name COLLATE NOCASE', projectId).map(toolOf);
}

function record(t: { id: string; project_id: string }, who: Who, action: string, detail = '') {
  run('INSERT INTO project_tool_history (tool_id, project_id, ts, who, agent_id, thread_id, action, detail) VALUES (?,?,?,?,?,?,?,?)', t.id, t.project_id, now(), who.name, who.agentId, who.threadId ?? null, action, detail.slice(0, 400));
}

export function toolHistory(id: string): ToolEvent[] {
  return all('SELECT ts, who, action, detail FROM project_tool_history WHERE tool_id = ? ORDER BY id DESC LIMIT 50', id) as ToolEvent[];
}

/** A tool's runs, newest first, each with its task and the latest preview that task posted. */
export function toolRuns(id: string, limit = 20): ToolRun[] {
  return all(
    `SELECT r.*, t.title AS task_title, t.state AS task_state,
       CASE WHEN r.kind = 'command' THEN r.preview_id ELSE (SELECT p.id FROM previews p WHERE p.task_id = r.task_id ORDER BY p.created_at DESC LIMIT 1) END AS pv
     FROM project_tool_runs r LEFT JOIN tasks t ON t.id = r.task_id WHERE r.tool_id = ? ORDER BY r.at DESC, r.id DESC LIMIT ?`,
    id, limit,
  ).map((r) => {
    const p = r.pv ? get('SELECT id, title, kind, created_at FROM previews WHERE id = ?', r.pv) : undefined;
    const j = r.job_id && (r.status === 'running' || r.status === 'queued') ? get('SELECT progress_n, progress_total, step, host_name FROM running_commands WHERE id = ?', r.job_id) : undefined;
    return {
      id: Number(r.id), tool_id: r.tool_id, kind: r.kind === 'command' ? 'command' : 'task', task_id: r.task_id, topic: r.topic, who: r.who, at: r.at, task_title: r.task_title ?? null, task_state: r.task_state ?? null,
      status: r.status ?? '', error: r.error ?? '', finished_at: r.finished_at ?? null,
      job: j ? { progress_n: j.progress_n ?? null, progress_total: j.progress_total ?? null, step: j.step ?? null, host: j.host_name ?? null } : null,
      preview: p ? { id: p.id, title: p.title, kind: p.kind, at: p.created_at } : null,
    };
  });
}

/** Every tool of a project with its last run, for the Tools page. */
export function toolsWithLastRun(projectId: string) {
  return listProjectTools(projectId).map((t) => ({ ...t, last_run: toolRuns(t.id, 1)[0] ?? null }));
}

/** For the card: a tool with its runs and history. */
export function toolDetail(id: string) {
  const t = getProjectTool(id);
  if (!t) return undefined;
  const built = t.task_id ? get('SELECT id, title, state FROM tasks WHERE id = ?', t.task_id) : undefined;
  // The newest preview a command run posted, shown on the card.
  const last = get("SELECT p.* FROM project_tool_runs r JOIN previews p ON p.id = r.preview_id WHERE r.tool_id = ? AND r.kind = 'command' ORDER BY r.at DESC, r.id DESC LIMIT 1", t.id);
  return { ...t, built_by: built ? { id: built.id, title: built.title, state: built.state } : null, runs: toolRuns(t.id), history: toolHistory(t.id), last_preview: last ?? null };
}

export const toolRef = (t: Pick<ProjectTool, 'id'>) => `[[${t.id}]]`;

export type ToolInput = {
  name?: string;
  purpose?: string;
  when_to_use?: string;
  kind?: ToolKind;
  command?: string;
  folder?: string;
  host?: string;
  duration?: string;
  steps?: string;
  produces?: string;
  /** kind command: the files a run writes, relative to its folder, one per line. */
  outputs?: string;
  /** The task that built it ('' clears it). */
  task?: string;
};
export type Result = { tool: ProjectTool; note?: string } | { error: string };

function check(t: ProjectTool): string | null {
  if (!t.name) return 'Give the tool a name.';
  if (t.name.length > NAME_MAX) return `A name is at most ${NAME_MAX} characters.`;
  if (!t.purpose) return 'Say what it is for (purpose).';
  if (t.purpose.length > PURPOSE_MAX) return `"What it is for" is at most ${PURPOSE_MAX} characters.`;
  if (!t.when_to_use) return 'Say when to use it, in one line (when_to_use).';
  if (t.when_to_use.length > LINE_MAX) return `"When to use" is one line: at most ${LINE_MAX} characters.`;
  if (t.kind !== 'command' && t.kind !== 'guided') return 'kind is "command" or "guided".';
  if (t.kind === 'command' && !t.command) return 'A command tool needs its command.';
  if (t.kind === 'guided' && !t.steps) return 'A guided tool needs its steps for an agent.';
  if (t.command.length > COMMAND_MAX) return `A command is at most ${COMMAND_MAX} characters.`;
  if (t.steps.length > STEPS_MAX) return `Steps are at most ${STEPS_MAX} characters.`;
  for (const [k, v] of [['folder', t.folder], ['host', t.host], ['duration', t.duration], ['produces', t.produces]] as const) if (v.length > LINE_MAX) return `${k} is at most ${LINE_MAX} characters.`;
  const outs = outputList(t.outputs);
  if (outs.length > OUTPUTS_MAX) return `At most ${OUTPUTS_MAX} output files.`;
  for (const o of outs) if (!/^[A-Za-z0-9._][A-Za-z0-9._/-]*$/.test(o) || o.split('/').includes('..')) return `Output "${o}" must be a plain path inside its folder (letters, digits, . _ - /).`;
  if (t.folder && (!/^[A-Za-z0-9._][A-Za-z0-9._/-]*$/.test(t.folder) || t.folder.split('/').includes('..'))) return 'The folder must be a plain path inside the project (letters, digits, . _ - /).';
  return null;
}

/** A command tool's output files, one per line (commas too). */
export const outputList = (s: string) => s.split(/[\n,]+/).map((x) => x.trim()).filter(Boolean);

/** A command tool's command must pass the danger check an agent's Bash call gets (triage.ts dangerContext). */
function dangerous(t: ProjectTool): string | null {
  if (t.kind !== 'command') return null;
  const project = getProject(t.project_id);
  if (!project) return null;
  const d = checkDanger('Bash', { command: t.command }, { ...dangerContext(project, { id: 'tool', run_host_id: null }), cwd: project.path });
  return d.dangerous ? `Refused by the danger check: ${d.reason}.` : null;
}

function tidy(t: ProjectTool): ProjectTool {
  return {
    ...t, name: clean(t.name), purpose: t.purpose.trim(), when_to_use: clean(t.when_to_use), command: t.command.trim(), folder: t.folder.trim(), host: t.host.trim(),
    duration: clean(t.duration), steps: t.steps.trim(), produces: clean(t.produces), outputs: outputList(t.outputs).join('\n'), task_id: t.task_id ? t.task_id.replace(/^\[\[([^\]|]+)(?:\|[^\]]*)?\]\]$/, '$1').trim() || null : null,
  };
}

function taken(projectId: string, name: string, self: string | null): string | null {
  const other = resolveProjectTool(projectId, name);
  return other && other.id !== self ? `A tool called "${other.name}" already exists: ${toolRef(other)}. Change that one, or pick another name.` : null;
}

function badTask(projectId: string, taskId: string | null): string | null {
  if (!taskId) return null;
  return get('SELECT id FROM tasks WHERE id = ? AND project_id = ?', taskId, projectId) ? null : `No task ${taskId} in this project.`;
}

function save(t: ProjectTool) {
  run(
    'UPDATE project_tools SET name = ?, purpose = ?, when_to_use = ?, kind = ?, command = ?, folder = ?, host = ?, duration = ?, steps = ?, produces = ?, outputs = ?, task_id = ?, updated_at = ? WHERE id = ?',
    t.name, t.purpose, t.when_to_use, t.kind, t.command, t.folder, t.host, t.duration, t.steps, t.produces, t.outputs, t.task_id, now(), t.id,
  );
}

export function createProjectTool(projectId: string, input: ToolInput, who: Who): Result {
  const at = now();
  const t = tidy({
    id: newId('tool'), project_id: projectId, name: input.name ?? '', purpose: input.purpose ?? '', when_to_use: input.when_to_use ?? '', kind: input.kind ?? (input.steps && !input.command ? 'guided' : 'command'),
    command: input.command ?? '', folder: input.folder ?? '', host: input.host ?? '', duration: input.duration ?? '', steps: input.steps ?? '', produces: input.produces ?? '', outputs: input.outputs ?? '',
    task_id: input.task ?? who.threadId ?? null, created_at: at, updated_at: at,
  });
  // The thread it came up in is the task that built it only when it is a task of this project.
  if (!input.task && t.task_id && !/^task_/.test(t.task_id)) t.task_id = null;
  const bad = check(t) ?? taken(projectId, t.name, null) ?? badTask(projectId, t.task_id) ?? dangerous(t);
  if (bad) return { error: bad };
  tx(() => {
    run('INSERT INTO project_tools (id, project_id, name, created_at, updated_at) VALUES (?,?,?,?,?)', t.id, projectId, t.name, at, at);
    save(t);
    record(t, who, 'created', t.name);
  });
  touchProject(projectId);
  return { tool: getProjectTool(t.id)! };
}

const FIELDS = ['name', 'purpose', 'when_to_use', 'kind', 'command', 'folder', 'host', 'duration', 'steps', 'produces', 'outputs'] as const;

export function updateProjectTool(id: string, input: ToolInput, who: Who): Result {
  const cur = getProjectTool(id);
  if (!cur) return { error: `No tool ${id}.` };
  const next = tidy({ ...cur, ...Object.fromEntries(FIELDS.filter((k) => input[k] !== undefined).map((k) => [k, input[k]])), task_id: input.task !== undefined ? input.task || null : cur.task_id });
  const bad = check(next) ?? taken(cur.project_id, next.name, cur.id) ?? (input.task !== undefined ? badTask(cur.project_id, next.task_id) : null) ?? (next.command !== cur.command || next.kind !== cur.kind ? dangerous(next) : null);
  if (bad) return { error: bad };
  const changed: string[] = FIELDS.filter((k) => next[k] !== cur[k]).map((k) => (k === 'name' ? `renamed from "${cur.name}"` : k.replace(/_/g, ' ')));
  if (next.task_id !== cur.task_id) changed.push('built by');
  if (!changed.length) return { tool: cur, note: 'Nothing changed.' };
  tx(() => {
    save(next);
    record(cur, who, 'changed', changed.join(', '));
  });
  touchProject(cur.project_id);
  return { tool: getProjectTool(id)! };
}

/** Removes a tool with its runs and history (the tasks its runs filed stay). */
export function removeProjectTool(id: string, who: Who): Result {
  const t = getProjectTool(id);
  if (!t) return { error: `No tool ${id}.` };
  tx(() => {
    run('DELETE FROM project_tool_runs WHERE tool_id = ?', id);
    run('DELETE FROM project_tool_history WHERE tool_id = ?', id);
    run('DELETE FROM project_tools WHERE id = ?', id);
  });
  void who;
  touchProject(t.project_id);
  return { tool: t };
}

/** Records a run: the task it filed, with its topic. */
export function recordRun(t: ProjectTool, taskId: string, topic: string, who: Who) {
  run('INSERT INTO project_tool_runs (tool_id, project_id, task_id, topic, who, at) VALUES (?,?,?,?,?,?)', t.id, t.project_id, taskId, topic, who.name, now());
  record(t, who, 'ran', `[[${taskId}]]${topic ? `: ${topic}` : ''}`);
  touchProject(t.project_id);
}

/** Records a command run Helm runs itself (projecttoolsjob.ts), status starting; `taskId`: the task it runs inside, or ''. */
export function recordCommandRun(t: ProjectTool, taskId: string, topic: string, who: Who): number {
  const id = Number(run("INSERT INTO project_tool_runs (tool_id, project_id, task_id, topic, who, at, kind, status) VALUES (?,?,?,?,?,?,'command','starting')", t.id, t.project_id, taskId, topic, who.name, now()).lastInsertRowid);
  record(t, who, 'ran', `${taskId ? `in [[${taskId}]]` : 'directly'}${topic ? `: ${topic}` : ''}`);
  touchProject(t.project_id);
  return id;
}

/** A stored duration as text: "about 30 min" as written, "30 min" gets "about " in front. */
export function durationText(d: string): string {
  const s = d.trim();
  return /^(about\b|around\b|roughly\b|~)/i.test(s) ? s : `about ${s}`;
}

/** How it runs, in one line: "`cmd` in folder on host, about 2 min" or "guided: steps for an agent". */
export function howLine(t: ProjectTool): string {
  if (t.kind === 'guided') return `guided (steps for an agent)${t.host ? ` on ${t.host}` : ''}${t.duration ? `, ${durationText(t.duration)}` : ''}`;
  return [`\`${t.command.split('\n')[0].slice(0, 160)}\``, t.folder ? `in ${t.folder}` : '', t.host ? `on ${t.host}` : '', t.duration ? durationText(t.duration) : ''].filter(Boolean).join(' ');
}

/** One line per tool: "- Name [[tool_x]]: when to use (produces …)". */
export function toolLine(t: ProjectTool, full = false): string {
  const head = `- ${t.name} ${toolRef(t)}: ${t.when_to_use}`;
  if (!full) return head;
  return [head, `  For: ${t.purpose.replace(/\s+/g, ' ')}`, `  Runs: ${howLine(t)}`, t.produces ? `  Produces: ${t.produces}` : '', t.kind === 'command' && t.outputs ? `  Outputs: ${outputList(t.outputs).join(', ')}` : '', t.task_id ? `  Built by [[${t.task_id}]]` : ''].filter(Boolean).join('\n');
}

const STOP = new Set('about after again against being before below between could doing during every first from have into itself just more most other over same should since some than that their them then there these they this those through under until very what when where which while with would your tool tools task tasks work make each only used using'.split(' '));
const words = (s: string) => new Set((s.toLowerCase().match(/[a-z0-9][a-z0-9-]{3,}/g) ?? []).filter((w) => !STOP.has(w)));

/**
 * The tools a task's text matches: named by id or name, or sharing at least two distinctive words with the tool's name,
 * purpose and "when to use". Most shared first.
 */
export function toolsFor(projectId: string, text: string): ProjectTool[] {
  if (!text.trim()) return [];
  const lower = text.toLowerCase();
  const have = words(text);
  const scored: [ProjectTool, number][] = [];
  for (const t of listProjectTools(projectId)) {
    if (lower.includes(t.id) || new RegExp(`(?<![\\w-])${t.name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`).test(lower)) {
      scored.push([t, 100]);
      continue;
    }
    let n = 0;
    for (const w of words(`${t.name} ${t.purpose} ${t.when_to_use}`)) if (have.has(w)) n++;
    if (n >= 2) scored.push([t, n]);
  }
  return scored.sort((a, b) => b[1] - a[1]).map(([t]) => t);
}

/** The project's tools matching a task, for its builder's brief, with how to register a new one. */
export function briefTools(t: Row): string {
  const found = toolsFor(t.project_id, `${t.title ?? ''}\n${t.description ?? ''}`).slice(0, BRIEF_TOOLS);
  const offer = 'If this work produces something the project will reuse (a repeated, user-facing or user-requested routine, or a visualisation), say so to the director and register it with set_project_tool; one-off scripts stay in the repository.';
  if (!found.length) return `Project tools: none match this task. ${offer}`;
  return `Project tools that match this task (use them where they fit; list_project_tools has the rest):\n${found.map((x) => toolLine(x, true)).join('\n')}\n${offer}`;
}

/** The director's Tools section: what they are for and the list (name and "when to use", capped). */
export function projectToolsPrompt(projectId: string): string {
  const tools = listProjectTools(projectId);
  const lines: string[] = [];
  let used = 0;
  for (const t of tools.slice(0, PROMPT_TOOLS)) {
    const l = toolLine(t);
    if (used + l.length > PROMPT_CHARS) break;
    lines.push(l);
    used += l.length + 1;
  }
  const left = tools.length - lines.length;
  return [
    `# Project tools`,
    `What this project built for repeated use ([[page:tools]]; not the Toolbox): each card says when to use it and how it runs. set_project_tool adds, changes or removes one; run_project_tool runs one with a topic (a command tool: Helm runs its command as a host job and posts its output as a preview, no agent; a guided one: a Scheduled Routine task whose builder posts the result); list_project_tools and find (kind tool) look them up. A tool is referenced as [[tool_…]].`,
    lines.length ? lines.join('\n') : '(No tools yet.)',
    left > 0 ? `${left} more not shown: list_project_tools has them all.` : '',
  ].filter(Boolean).join('\n');
}

/** A run in a line: its task, or (a command run) its state, error and preview. */
export function runLine(r: ToolRun): string {
  if (r.kind === 'task') return `[[${r.task_id}]]${r.preview ? `, preview [[${r.preview.id}]]` : ''}`;
  const where = r.task_id ? ` in [[${r.task_id}]]` : '';
  if (r.status === 'done') return `ran${where}${r.preview ? `, preview [[${r.preview.id}]]` : ''}`;
  if (r.status === 'cancelled') return `cancelled${where}`;
  if (r.status === 'failed') return `failed${where}: ${r.error.split('\n')[0].slice(0, 200)}${r.preview ? ` (preview [[${r.preview.id}]])` : ''}`;
  return `${r.status}${where}`;
}

/** list_project_tools: every tool, or those matching a query (name first, then any field). */
export function renderProjectTools(projectId: string, query?: string): string {
  const tools = listProjectTools(projectId);
  if (!tools.length) return 'This project has no tools yet.';
  const q = query?.trim().toLowerCase();
  const shown = q ? tools.filter((t) => [t.id, t.name, t.purpose, t.when_to_use, t.command, t.steps, t.produces].some((v) => v.toLowerCase().includes(q))) : tools;
  if (!shown.length) return `No tool matches "${query}".`;
  return `${shown.length} tool${shown.length === 1 ? '' : 's'}:\n${shown
    .map((t) => {
      const last = toolRuns(t.id, 1)[0];
      return `${toolLine(t, true)}${last ? `\n  Last run: ${runLine(last)}` : ''}`;
    })
    .join('\n')}`;
}
