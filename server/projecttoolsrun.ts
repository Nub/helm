import { addTaskMessage } from './tasks.ts';
import { builderTask } from './buildtask.ts';
import { TOPIC_MAX, howLine, recordCommandRun, recordRun, toolRef } from './projecttools.ts';
import { processRole } from './role.ts';
import type { ProjectTool, Who } from './projecttools.ts';
import { get, now, run } from './db.ts';
import type { Row } from './db.ts';

/**
 * Running a project tool (projecttools.ts): the user's Run on its card, or a director's run_project_tool. Helm files a
 * Scheduled Routine task from the card (builderTask: Waiting while the project holds new work) carrying the tool's recipe,
 * the topic and "post the result as a preview", links it to the tool, and the card shows the run and its latest preview.
 *
 * A command tool is not given to an agent: Helm records the run and runs its command itself (projecttoolsjob.ts), with
 * no task (a run inside a task, `who.threadId`, posts its preview there). That module, loaded in the runner, registers
 * the starter; the web service hands the run to the runner instead (projecttoolsapi.ts, runner.ts op 'tool-run').
 */
export function runProjectTool(t: ProjectTool, topicIn: string | undefined, who: Who): { task: Row } | { run: number } | { error: string } {
  const topic = (topicIn ?? '').replace(/\s+/g, ' ').trim();
  if (topic.length > TOPIC_MAX) return { error: `A topic is at most ${TOPIC_MAX} characters.` };
  if (t.kind === 'command') {
    const inside = who.threadId && get('SELECT id FROM tasks WHERE id = ? AND project_id = ?', who.threadId, t.project_id) ? who.threadId : '';
    const id = recordCommandRun(t, inside, topic, who);
    if (processRole() !== 'web') startToolRunNow(id);
    return { run: id };
  }
  const how = [`- Steps:`, ...t.steps.split('\n').map((l) => `  ${l}`), t.host ? `- Host: ${t.host}` : '', t.duration ? `- Expected duration: ${t.duration}` : ''];
  const brief = [
    '## Features',
    `- Run the project tool ${toolRef(t)} (${t.name})${topic ? ` on this topic: ${topic}` : ''}, by its recipe below.`,
    `- What it is for: ${t.purpose.replace(/\s+/g, ' ')}`,
    ...how.filter(Boolean),
    t.produces ? `- It produces: ${t.produces}` : '',
    '- Post the result as a preview on this task (post_preview). Change the tool itself only if its recipe is broken; then fix the card with set_project_tool and say so.',
    '',
    '## Done when',
    '1. The tool ran by its recipe and its result is posted as a preview on this task.',
  ].filter((l, i, a) => l !== '' || a[i - 1] !== '').join('\n');
  const task = builderTask(t.project_id, {
    title: `Run ${t.name}${topic ? `: ${topic}` : ''}`,
    brief,
    touches: [`(run of ${t.name})`],
    check: `The tool ran by its recipe (${howLine(t)}) and its result is posted as a preview on this task.`,
    tier: 'routine',
    tierReason: 'a project tool run by its recipe',
  });
  addTaskMessage(task, { author: 'system', name: 'Helm' }, `${who.name === 'You' ? 'You ran' : `${who.name} ran`} ${toolRef(t)}${topic ? ` on: ${topic}` : ''}.`, 'state');
  recordRun(t, task.id, topic, who);
  return { task };
}

/** How command runs are started, cancelled and stopped: projecttoolsjob.ts registers them in the runner. */
type ToolRunOps = { start: (runId: number) => void; cancel: (runId: number) => void; stopProject: (projectId: string) => void };
let ops: ToolRunOps | null = null;
export const onToolRunOps = (o: ToolRunOps) => {
  ops = o;
};
function need(): ToolRunOps {
  if (!ops) throw new Error('No command-tool runner is loaded in this process (projecttoolsjob.ts).');
  return ops;
}
/** The web service hands these to the runner (runner.ts ops tool-run, tool-cancel, tool-stop). */
const toRunner = (op: string, args: unknown) => run('INSERT INTO runner_commands (op, args, created_at) VALUES (?,?,?)', op, JSON.stringify(args), now());

/** Start a recorded command run in this process (the runner, or one process). */
export const startToolRunNow = (runId: number) => need().start(runId);
export const cancelToolRunNow = (runId: number) => need().cancel(runId);
export const stopProjectToolRunsNow = (projectId: string) => need().stopProject(projectId);

/** The card's Cancel: the run stops, its workspace ends, and it shows Cancelled. */
export function cancelToolRun(runId: number) {
  if (processRole() === 'web') toRunner('tool-cancel', { runId });
  else cancelToolRunNow(runId);
}
/** The user stopped the project: Helm's own jobs in it stop too (projectmode.ts stopAll). */
export function stopProjectToolRuns(projectId: string) {
  if (processRole() === 'web') toRunner('tool-stop', { projectId });
  else ops?.stopProject(projectId);
}
