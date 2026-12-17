import { tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { get } from './db.ts';
import { COMMAND_MAX, LINE_MAX, NAME_MAX, OUTPUTS_MAX, PURPOSE_MAX, STEPS_MAX, TOPIC_MAX, createProjectTool, removeProjectTool, renderProjectTools, resolveProjectTool, toolLine, toolRef, updateProjectTool } from './projecttools.ts';
import type { Who } from './projecttools.ts';
import { runProjectTool } from './projecttoolsrun.ts';
import type { ToolAccess } from './tools.ts';

const ok = (text: string) => ({ content: [{ type: 'text' as const, text }] });
const fail = (text: string) => ({ content: [{ type: 'text' as const, text }], isError: true });

/**
 * The project's tools (projecttools.ts), not the Toolbox: list_project_tools for everyone, set_project_tool for
 * directors and builders, run_project_tool for directors.
 */
export function projectToolTools(agentId: string, access: ToolAccess) {
  const me = () => get('SELECT id, name, project_id, task_id, parent_id FROM agents WHERE id = ?', agentId)!;
  const who = (thread?: string): Who => {
    const a = me();
    return { name: a.name, agentId, threadId: thread || a.task_id || null };
  };
  const isDirector = access.manager && access.root;
  const tools: any[] = [
    tool(
      'list_project_tools',
      "The project's tools (what it built for repeated use; not the Toolbox): each with when to use it, how it runs, what it produces, the task that built it and its last run. With query: only those mentioning it.",
      { query: z.string().max(NAME_MAX).optional().describe('Words to look for') },
      async ({ query }) => ok(renderProjectTools(me().project_id, query)),
    ),
    tool(
      'set_project_tool',
      `Keep the project's tools: cards for what the project built for repeated use, which the user sees and runs on the Tools page. Register one when work produces a repeated, user-facing or user-requested routine (a benchmark walkthrough, a notes or presentation tool) or a visualisation tool, not every script: one-off helpers stay in the repository.${isDirector ? '' : ' Agree it with the director first (ask_manager).'} Create one (name, purpose, when_to_use, and command or steps), change one (tool: its id or name; give only what changes), or remove it.`,
      {
        tool: z.string().max(NAME_MAX + 20).optional().describe('The tool to change: its id ([[tool_…]]) or name. Leave out to create one'),
        name: z.string().min(1).max(NAME_MAX).optional().describe('Its name'),
        purpose: z.string().max(PURPOSE_MAX).optional().describe('What it is for, in a sentence or two'),
        when_to_use: z.string().max(LINE_MAX).optional().describe('When to use it, in one line'),
        kind: z.enum(['command', 'guided']).optional().describe('"command": a command to run; "guided": steps an agent follows. Default: command when given one'),
        command: z.string().max(COMMAND_MAX).optional().describe('kind command: the exact command. Helm runs it itself with no agent, in a clean checkout of main on its host; the topic is in $HELM_TOPIC, and {topic} in the command stands for it, quoted. It must pass the danger check'),
        folder: z.string().max(LINE_MAX).optional().describe('kind command: the folder it runs in, relative to the project'),
        host: z.string().max(LINE_MAX).optional().describe('The machine it runs on (a host name; empty: this machine)'),
        duration: z.string().max(LINE_MAX).optional().describe('How long a run takes, e.g. "2 min"'),
        steps: z.string().max(STEPS_MAX).optional().describe('kind guided: the steps for an agent, as a markdown list'),
        produces: z.string().max(LINE_MAX).optional().describe('What a run produces, e.g. "a chart of frame times, posted as a preview"'),
        outputs: z.string().max(OUTPUTS_MAX * LINE_MAX).optional().describe(`kind command: the files a run writes, relative to its folder, one per line (at most ${OUTPUTS_MAX}): each is posted as a preview by its kind (image, video, HTML, PDF, markdown; a .json with a "series" array as a chart). None: the last lines of output are posted`),
        task: z.string().max(40).optional().describe('The task that built it; default: your current task'),
        remove: z.boolean().optional().describe('Remove the tool'),
      },
      async (input) => {
        const pid = me().project_id;
        const by = who();
        const { tool: name, remove, ...fields } = input;
        if (!name) {
          if (remove) return fail('Name the tool (tool) to remove.');
          const r = createProjectTool(pid, fields, by);
          return 'error' in r ? fail(r.error) : ok(`Created ${toolRef(r.tool)}:\n${toolLine(r.tool, true)}`);
        }
        const t = resolveProjectTool(pid, name);
        if (!t) return fail(`No tool is called "${name}". Leave tool out to create one; list_project_tools shows them all.`);
        if (remove) {
          const r = removeProjectTool(t.id, by);
          return 'error' in r ? fail(r.error) : ok(`Removed ${t.name}.`);
        }
        const r = updateProjectTool(t.id, fields, by);
        return 'error' in r ? fail(r.error) : ok(`${r.note ?? 'Saved'} ${toolRef(r.tool)}:\n${toolLine(r.tool, true)}`);
      },
    ),
  ];
  if (isDirector) {
    tools.push(
      tool(
        'run_project_tool',
        "Run one of the project's tools, with a topic when it takes one (what to run it on). A command tool: Helm runs its command itself as a host job, no agent, and posts its output as a preview (on the task you name in thread, if any). A guided tool: Helm files a Scheduled Routine task carrying its steps and the topic, whose builder posts the result. The tool's card shows the run and its preview. Use it when the user asks, or to present work to the user with a matching tool.",
        {
          tool: z.string().min(1).max(NAME_MAX + 20).describe('The tool: its id ([[tool_…]]) or name'),
          topic: z.string().max(TOPIC_MAX).optional().describe('What to run it on, in a line'),
          thread: z.string().max(40).optional().describe('A command tool: the task whose page gets its preview; default none'),
        },
        async ({ tool: name, topic, thread }) => {
          const t = resolveProjectTool(me().project_id, name);
          if (!t) return fail(`No tool is called "${name}"; list_project_tools shows them all.`);
          const r = runProjectTool(t, topic, { ...who(), threadId: thread?.replace(/^\[\[|\]\]$/g, '').trim() || null });
          if ('error' in r) return fail(r.error);
          if ('run' in r) return ok(`Helm runs ${toolRef(t)}${topic ? ` on: ${topic}` : ''} itself, no agent: its card shows the run, and its output is posted as a preview when it ends${thread ? ` (on ${thread})` : ''}.`);
          return ok(`Filed [[${r.task.id}]] (${r.task.state === 'waiting' ? 'Waiting: the project is not running' : 'Scheduled'}) to run ${toolRef(t)}${topic ? ` on: ${topic}` : ''}.`);
        },
      ),
    );
  }
  return tools;
}
