// A fresh builder's first prompt, by part: what Claude Code's context holds on a builder's first call, measured with
// the SDK's context breakdown (getContextUsage, the /context command: exact counts from the token-count API).
//
//   node server/checks/firstprompt.ts --agent <builder or director agent id> [--db <helm.db>] [--claude <path>] [--json out.json] [--brief brief.md]
//
// It reads a backup of the database (never the live file), rebuilds the builder's options as runtime.ts startLive does
// (system prompt append, Helm tools, its subagents, the project's settings and CLAUDE.md files) with today's code, and
// its brief as dispatch.ts builderBrief writes it. No message is sent: no model call is made. Toolbox servers and
// plugins are left out. Run it on two commits to compare.
//
// Parts: the base prompt (Claude Code's own), Helm's system prompt and the knowledge in it, the built-in tools, the
// Helm tools, CLAUDE.md files, skills, subagent definitions, and the brief with its related past work and knowledge.
// The brief's parts are split by characters within the brief's measured total.
// A director (no parent) is measured as a fresh director session starts: its system prompt and tools, and the first
// message Helm gives it at a restart (contextsave.ts restartBuilder: note, worklist, requests, work in flight, the
// user's last messages), written on the scratch copy. --no-carry leaves that message out (the before of that change).
import '../testenv.ts';
import { SCRATCH } from '../testenv.ts';
import { DatabaseSync, backup } from 'node:sqlite';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const arg = (k: string) => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const src = arg('--db') ?? join(homedir(), '.helm', 'helm.db');
const agentId = arg('--agent');
if (!agentId) throw new Error('--agent <builder or director agent id> is required');
const claude = arg('--claude') ?? execFileSync('bash', ['-c', 'command -v claude'], { encoding: 'utf8' }).trim();

const from = new DatabaseSync(src, { readOnly: true });
await backup(from, join(SCRATCH, 'helm.db'));
from.close();

const { query } = await import('@anthropic-ai/claude-agent-sdk');
const { get } = await import('../db.ts');
const { getProject, projectStructure } = await import('../store.ts');
const { buildSystemPrompt, isManager } = await import('../structure.ts');
const { hostsPromptSection } = await import('../hosts.ts');
const { knowledgeForPrompt, withSubagentKnowledge } = await import('../knowledge.ts');
const { modePromptSection } = await import('../projectmode.ts');
const { makeHelmServer } = await import('../tools.ts');
const { subagentDefs } = await import('../subagents.ts');
const { builderBrief } = await import('../dispatch.ts');
const { relatedBlock } = await import('../related.ts');
const { sessionHiddenTools } = await import('../agents.ts');

const agent = get('SELECT * FROM agents WHERE id = ?', agentId)!;
if (!agent) throw new Error(`no agent ${agentId}`);
const director = !agent.parent_id;
const task = director ? null : get('SELECT * FROM tasks WHERE id = ?', agent.task_id ?? '');
if (!director && !task) throw new Error(`agent ${agentId} has no task`);
const project = getProject(agent.project_id)!;
const structure = projectStructure(project);
const role = structure.roles.find((r) => r.id === agent.role_id)!;
const parent = agent.parent_id ? get('SELECT * FROM agents WHERE id = ?', agent.parent_id) : undefined;
const knowledge = knowledgeForPrompt(project.id, agent);
const helmPrompt = (k: string | null) => {
  const mode = modePromptSection(agent, isManager(structure, role));
  const p = buildSystemPrompt(project, structure, role, agent, parent, hostsPromptSection(project.id), k);
  return mode ? `${p}\n\n${mode}` : p;
};
const { restartBuilder } = await import('../contextsave.ts');
const { renderChecklist } = await import('../store.ts');
// A director's restart message, as the fresh session gets it (Helm's note when it gave none).
const carry = !process.argv.includes('--no-carry');
const brief = !director ? builderBrief(task!, agent.name) : carry ? restartBuilder({ ...agent, restart_note: null, restart_chosen: null }, 250_000, '', renderChecklist(agent.id)) : '';
if (arg('--brief')) writeFileSync(arg('--brief')!, brief);

type Usage = { categories: { id?: string; name: string; tokens: number; kind?: string; isDeferred?: boolean }[]; mcpTools?: { name: string; tokens: number; isLoaded?: boolean }[] };
async function measure(append: string, helm = true): Promise<Usage> {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  async function* input() {
    await gate;
  }
  const q = query({
    prompt: input() as any,
    options: {
      cwd: project.path,
      systemPrompt: { type: 'preset', preset: 'claude_code', append },
      mcpServers: helm ? { helm: makeHelmServer(agent.id, { send: async () => {}, close: async () => {}, markComplete: () => {} } as any) } : {},
      strictMcpConfig: true,
      settingSources: ['project', 'local'],
      ...(director ? {} : { agents: withSubagentKnowledge(subagentDefs(project.id), project.id, agent) }),
      allowedTools: ['mcp__helm'],
      disallowedTools: sessionHiddenTools(agent),
      pathToClaudeCodeExecutable: claude,
      env: { ...process.env, CLAUDE_AGENT_SDK_CLIENT_APP: 'helm/0.1' },
    },
  });
  try {
    // The in-process Helm server connects after start-up: its tools count only once it is connected.
    for (let i = 0; helm && i < 50; i++) {
      const s = await q.mcpServerStatus();
      if (s.some((x) => x.name === 'helm' && x.status === 'connected')) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    return (await q.getContextUsage({ detail: 'full' })) as unknown as Usage;
  } finally {
    release();
    q.close();
  }
}
const cat = (u: Usage, id: string) => u.categories.filter((c) => c.id === id && c.kind !== 'deferred').reduce((n, c) => n + c.tokens, 0);
const used = (u: Usage) => u.categories.filter((c) => c.kind === 'used' && c.id !== 'messages').reduce((n, c) => n + c.tokens, 0);

const full = await measure(helmPrompt(knowledge));
const withBrief = brief ? await measure(`${helmPrompt(knowledge)}\n\n${brief}`) : full;
const noKnowledge = await measure(helmPrompt(null));
const bare = await measure('', false);

const sp = (u: Usage) => cat(u, 'system_prompt');
const briefTokens = sp(withBrief) - sp(full);
const perChar = brief.length ? briefTokens / brief.length : 0;
const related = task ? relatedBlock(task) : '';
const briefKnowledge = /# Project knowledge[\s\S]*?(?=\n\nCheck: )/.exec(brief)?.[0] ?? '';
const mcp = full.categories.filter((c) => /mcp/i.test(c.id ?? c.name) && c.kind === 'used').reduce((n, c) => n + c.tokens, 0);
const parts: Record<string, number> = {
  'Claude Code base prompt': sp(bare),
  'Helm system prompt': sp(noKnowledge) - sp(bare),
  'Knowledge (system prompt)': sp(full) - sp(noKnowledge),
  'Built-in tools': cat(full, 'system_tools'),
  'Helm tools': mcp,
  'CLAUDE.md and memory': cat(full, 'memory_files'),
  'Skills': cat(full, 'skills'),
  'Subagent definitions': cat(full, 'custom_agents') + cat(full, 'agents'),
  'Brief: task': Math.round((brief.length - related.length - briefKnowledge.length) * perChar),
  'Brief: related past work': Math.round(related.length * perChar),
  'Brief: knowledge': Math.round(briefKnowledge.length * perChar),
};
const total = Object.values(parts).reduce((a, b) => a + b, 0);
const out = { agent: agentId, task: task?.id ?? null, parts, total, measuredTotal: used(full) + briefTokens, categories: full.categories, mcpTools: full.mcpTools?.map((t) => ({ name: t.name, tokens: t.tokens, loaded: t.isLoaded })) };
console.log(JSON.stringify({ parts, total, measuredTotal: out.measuredTotal }, null, 1));
if (arg('--json')) writeFileSync(arg('--json')!, JSON.stringify(out, null, 1));
process.exit(0);
