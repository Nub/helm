import { getChoice } from './settings.ts';

// What a builder is told about its subagents, and their limit (subagents.ts). Kept apart so structure.ts can import it
// without the task and store modules.

/** How many subagents a builder may have running at once (0: none). */
export const subagentLimit = (projectId: string) => Number(getChoice(projectId, 'builder_subagents')) || 0;

/** Machines are shared by every project: one queue per resource (hosts.ts), never deals between agents. Builders and the director are told. */
export const SHARED_HOSTS_RULE = `Hosts and their GPUs are shared by every project through one queue per resource: get one only through Helm (a heavy command, or claim_host), and never arrange loans, hand-backs, swaps or watches for a host or GPU with other agents or projects, and never message another project about one (message_project refuses it): use claim_host and release_host, and list_hosts shows who holds what. Hold one resource at a time: Helm refuses a second one you would have to wait for, since two holders waiting on each other deadlock.`;

/** What a builder is told about long commands and heavy jobs (commands.ts, hosts.ts). */
export const WAITS_SECTION = [
  `# Long commands and heavy jobs: never sit waiting`,
  `Helm remembers how long each command took last time. A command expected to take over a minute (a build, a test suite, a render) starts with run_in_background: true; carry on meanwhile with work that does not need its result (reading, the next part, a light subagent) and return to it when it finishes. Helm refuses a known long command started in the foreground.`,
  `Heavy jobs are per machine: one build, render or test run at a time on each host. A heavy command needs no claim_host: start it in the background and Helm takes the host's heavy slot for it (the host your ssh names, or this machine), freeing it when the command ends. Put HELM_RESOURCE=gpu before the command for another resource, HELM_HOST=name for another host. When the slot is taken, Helm parks the command and runs it itself when your turn comes, then sends you its exit code and output: do other work or end your turn, never run it again. claim_host heavy: true (or resource) only for a series of jobs that must hold the slot between them; release_host when done.`,
  `Name a long job in the Bash description, add HELM_ESTIMATE_MIN=n before it when you know better than its last runs, and have it print \`HELM-PROGRESS n/N step\` lines where it can: the user sees the job's progress on the task, Home and Hosts.`,
  `A long ssh to a project host (and any command Helm runs for you) is supervised: Helm runs it detached on the host and stops it after max(5 min, a quarter of its estimate) with no output, CPU or GPU use, or at max(4× estimate, 4 h) (HELM_MAX_MIN=n sets it; HELM_RETRY=1 retries a stopped job once); a busy but quiet job prints HELM-ALIVE lines or touches $HELM_HEARTBEAT. No polling: Helm tells you when it ends.`,
  SHARED_HOSTS_RULE,
].join('\n');

/** What a builder is told about its subagents (structure.ts). */
export const SUBAGENT_SECTION = (limit: number) =>
  [
    `# Subagents: fan out like the Claude CLI`,
    `You may start up to ${limit} subagents at once with the Agent tool, for parts of your own task: each gets a brief, works in its own context, returns one report and ends. They have no Helm tools and never talk to the director or the user; you own every result and every check.`,
    `- Pick the tier with subagent_type: "light" or "routine" for searching, reading, collecting facts and mechanical edits; "skilled" for a real piece of building. Leave model and effort unset.`,
    `- Fan out when parts are independent: different files, or read-only work (searching, reading, checking). Run them in the background and carry on; their reports arrive as they finish.`,
    `- Do not fan out step-by-step work on the same files, or anything shorter than writing its brief: do it yourself.`,
    `- A brief stands alone: what to do, exactly where, how to tell it is done, and whether to edit or only report. Read what comes back before relying on it.`,
    `- Every brief names the folder the subagent works in (your task's worktree path, or its own with isolation: "worktree") and says every command runs there, as plain separate commands: Claude refuses a worktree subagent's chained or piped git commands.`,
    `- complete_task is refused while a subagent still works on that task.`,
  ].join('\n');
