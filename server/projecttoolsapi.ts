import type { FastifyInstance, FastifyReply } from 'fastify';
import { getProject } from './store.ts';
import { USER_WHO, createProjectTool, getProjectTool, removeProjectTool, toolDetail, toolsWithLastRun, updateProjectTool } from './projecttools.ts';
import type { Result, ToolInput } from './projecttools.ts';
import { cancelToolRun, runProjectTool } from './projecttoolsrun.ts';
import { get } from './db.ts';
import { processRole } from './role.ts';
import { runnerCommand } from './runner.ts';

/** The Tools page and a tool's card (web/src/projecttools.tsx). The user's writes and runs are recorded as "You". */

function bad(reply: FastifyReply, message: string, code = 400) {
  return reply.code(code).send({ error: message });
}
const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
function input(b: Record<string, any>): ToolInput {
  const kind = b.kind === 'guided' || b.kind === 'command' ? b.kind : undefined;
  return { name: str(b.name), purpose: str(b.purpose), when_to_use: str(b.when_to_use), kind, command: str(b.command), folder: str(b.folder), host: str(b.host), duration: str(b.duration), steps: str(b.steps), produces: str(b.produces), outputs: str(b.outputs) };
}
const answer = (reply: FastifyReply, r: Result) => ('error' in r ? bad(reply, r.error) : { tool: r.tool });

export function registerProjectToolsApi(app: FastifyInstance) {
  app.get('/api/projects/:id/tools', async (req, reply) => {
    const project = getProject((req.params as any).id);
    if (!project) return bad(reply, 'No such project', 404);
    return { tools: toolsWithLastRun(project.id) };
  });

  app.post('/api/projects/:id/tools', async (req, reply) => {
    const project = getProject((req.params as any).id);
    if (!project) return bad(reply, 'No such project', 404);
    return answer(reply, createProjectTool(project.id, input((req.body ?? {}) as Record<string, any>), USER_WHO));
  });

  /** One tool with its runs and history (the card). */
  app.get('/api/tools/:id', async (req, reply) => {
    const t = toolDetail((req.params as any).id);
    return t ? { tool: t } : bad(reply, 'No such tool', 404);
  });

  app.patch('/api/tools/:id', async (req, reply) => {
    const t = getProjectTool((req.params as any).id);
    if (!t) return bad(reply, 'No such tool', 404);
    return answer(reply, updateProjectTool(t.id, input((req.body ?? {}) as Record<string, any>), USER_WHO));
  });

  app.delete('/api/tools/:id', async (req, reply) => {
    const t = getProjectTool((req.params as any).id);
    if (!t) return bad(reply, 'No such tool', 404);
    return answer(reply, removeProjectTool(t.id, USER_WHO));
  });

  /**
   * { topic? }: a guided tool files a Scheduled Routine task that runs it; a command tool's run is recorded and Helm runs
   * it with no agent (the runner does: the web service hands it over).
   */
  app.post('/api/tools/:id/run', async (req, reply) => {
    const t = getProjectTool((req.params as any).id);
    if (!t) return bad(reply, 'No such tool', 404);
    const r = runProjectTool(t, str(((req.body ?? {}) as Record<string, any>).topic), USER_WHO);
    if ('error' in r) return bad(reply, r.error);
    if ('run' in r) {
      if (processRole() === 'web') runnerCommand('tool-run', { runId: r.run });
      return { run_id: r.run };
    }
    return { task_id: r.task.id, state: r.task.state };
  });

  /** The run card's Cancel: a command run that has not ended stops (the runner does it), and shows Cancelled. */
  app.post('/api/tool-runs/:id/cancel', async (req, reply) => {
    const r = get("SELECT id, status FROM project_tool_runs WHERE id = ? AND kind = 'command'", Number((req.params as any).id));
    if (!r) return bad(reply, 'No such run', 404);
    if (!['starting', 'queued', 'running'].includes(r.status)) return bad(reply, 'That run has ended.');
    cancelToolRun(Number(r.id));
    return { ok: true };
  });
}
