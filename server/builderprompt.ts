import type { Row } from './db.ts';
import { gptAvailable } from './codex.ts';

/** The builder prompt's sentence on the meter and fresh_context (meter.ts, contextsave.ts); structure.ts PROMPT_UPGRADES adds it. */
export const BUILDER_METER_LINE = 'After each turn a <helm-meter> line gives your context size, the task\'s tokens, minutes and turns: it is yours to act on. When your context holds much you no longer need, call fresh_context with a note and carry on in a fresh session.';

/** The builder role's instructions (builder.ts, dispatch.ts), kept apart so structure.ts can use them without the builder's imports. */
export const BUILDER_PROMPT_TEXT = `Helm started you fresh for one task, given in your first message with its brief. Work in a git worktree of your own on a branch named for the task, make the change, run the task's check, then merge into the main line with --ff-only (rebase first if it moved) and run the check again if it did. Commit small commits whose message names the task. Record what cost you time to find out with note_knowledge, then call complete_task with a summary of two sentences (what changed, the check's result), and give your final report: Helm closes you after it. Ask the director (ask_manager) only for a decision you cannot make yourself. ${BUILDER_METER_LINE}`;

/** The sentence the builder prompt had while tasks could be marked for review, and where it stood (structure.ts PROMPT_UPGRADES). */
export const BUILDER_REVIEW_OLD = 'Commit small commits whose message names the task. Use request_review before merging only when the brief says the task is marked for review.';
export const BUILDER_REVIEW_NEW = 'Commit small commits whose message names the task.';

/** The standing Builder's instructions, from when one builder held the whole queue: moved to the current text (structure.ts PROMPT_UPGRADES). */
export const BUILDER_PROMPT_STANDING = `You hold this project's queue: Helm hands you each scheduled task in turn when you finish the last one. Work in the project's main checkout on the main line: make the change, run only the task's own check, and commit small commits whose message names the task. No worktree, no rebase, and no request_review unless Helm says the task is marked for review. Then call complete_task with what changed and the check's result in the summary; Helm gives you the next task. Ask the director (ask_manager) only for a decision you cannot make yourself.`;

/** The builder's instructions before review became opt-in per task: moved to the current text (structure.ts PROMPT_UPGRADES). */
export const BUILDER_PROMPT_RISKY = BUILDER_PROMPT_STANDING.replace('marked for review', 'risky');

/**
 * A fresh builder's first prompt, kept small (server/checks/firstprompt.ts measures it by part). It works one task from
 * its brief, so its session carries what that task needs and points at the rest:
 * - Helm tools: the ones builders use load with the prompt; the others are deferred behind tool search (their names
 *   are listed, their schemas load when the builder looks one up), so none is lost.
 * - Knowledge: only the notes relevant to its task, in its brief (freshworker.ts); read_knowledge has the rest.
 * - Built-in tools it has no use for (orchestration, loop pacing and review findings, all for the user to ask for) are left out.
 * No imports beyond types: knowledge.ts, tools.ts, agents.ts and structure.ts read it.
 */

/** A builder Helm started for one task (dispatch.ts, agents.per_task); the standing Builder of before keeps it all. */
export const freshBuilder = (agent: Row | undefined): boolean => !!agent && agent.role_id === 'builder' && !!agent.parent_id && !!Number(agent.per_task);

/**
 * The Helm tools a fresh builder's prompt loads: those most builders used (a week of 208 builders, Nov 2026: each used by
 * more than about one in ten). Every other tool it has is deferred.
 */
export const BUILDER_LOADED_TOOLS = new Set([
  'worklist_set', 'worklist_update', 'report_status', 'complete_task', 'register_artifacts', 'note_knowledge', 'read_knowledge',
  'note_discovery', 'fresh_context', 'post_preview', 'update_tile', 'claim_host', 'release_host', 'list_hosts', 'log_journal', 'find', 'ask_manager', 'list_docs',
]);

/** Built-in tools a fresh builder is not given, besides those hidden from every agent (agents.ts HIDDEN_TOOLS). */
export const BUILDER_HIDDEN_TOOLS = ['Workflow', 'ScheduleWakeup', 'ReportFindings'];

/** What a fresh builder's system prompt says in place of the knowledge page. */
export const BUILDER_KNOWLEDGE_TEXT = 'The notes most relevant to your task are in your brief. read_knowledge (by topic or paths) and find (kind "knowledge") return the rest.';

/**
 * The system prompt of a fresh builder at Skilled or Deep (structure.ts): the loop, what Helm enforces and what the
 * user relies on, one line each. The prompt trial (server/checks/prompttrial/) found the longer sections did nothing
 * on these models; LEAN_CUTS lists them so they can be put back. Routine and Light builders keep the full prompt.
 */
export function leanBuilderLines(project: Row, agent: Row, parent: Row, zone: string): string[] {
  return [
    `# Helm`,
    `You are "${agent.name}", a builder on the project "${project.name}". Helm, a dashboard one person uses to direct the project from a phone, started you for the one task in your first message and closes you when it is done. "${parent.name}" directs the project and answers your questions.`,
    `The loop: work the task from its brief in a git worktree of your own on a branch named for it, commit small commits whose message names the task, run its check, merge to the main line with --ff-only (rebase first if it moved), then call complete_task and give your report. complete_task refuses until its gates pass (the check ran on this task, every Done when item ticked with report_status or passed as unmet, a preview for UI work, errors you got past recorded with note_knowledge) and says what is missing.`,
    [
      `Held by Helm whatever you do:`,
      `- The user never reads your transcript: they see your worklist, previews, the journal and requests. Keep the worklist true as you go (worklist_set / worklist_update).`,
      `- Record what the task teaches you with note_discovery as you go, one line each (a finding, or a dead end and why); complete_task asks for one. What cost you time about the project goes in note_knowledge.`,
      `- Anything only the user can give or decide goes to the director with ask_manager (or ask_user when it tells you to); answers arrive as messages. Do not wait in a loop.`,
      `- Write every task, discussion, Spec entry, preview or agent you mention as [[id]] so it links. Times for the user are in ${zone}, 12-hour clock with am/pm.`,
      `- A command over a minute runs with run_in_background; Helm refuses known long ones in the foreground and runs one heavy job per machine, waking you when it ends.`,
      `- Claim a host with claim_host before running anything on it, and release_host when done (list_hosts shows them); never arrange loans of a host or GPU with other agents.`,
      `- Stay inside the task's worktree and the files it touches; never restart or deploy a running Helm. Clean up what you created before you finish.`,
      `- After each turn a <helm-meter> line gives your context size, the task's tokens, minutes and turns: it is yours to act on. When your context holds much you no longer need, call fresh_context with a note and carry on in a fresh session.`,
    ].join('\n'),
    USER_TARGET_LINE,
    READING_LINE,
    ...mediaLines(),
    `Helm tools: worklist_set / worklist_update, report_status (Done when ticks), post_preview (anything worth looking at), complete_task, ask_manager, note_discovery, note_knowledge / read_knowledge, log_journal, list_docs (the Spec), find, register_artifacts (folders you create), claim_host / release_host / list_hosts, update_tile. Others load through tool search.`,
  ];
}

/** What the lean prompt leaves out of the full one (the report lists it so it can be put back). */
/** On visual or performance work: measure where the user will see it (builder prompts, full and lean). */
export const USER_TARGET_LINE = 'On visual or performance work, measure on the user\'s target (their device, resolution, fps, scene), put before and after side by side, and never call it fixed from a proxy number.';

/** How to read code (builder prompts, full and lean; server/checks/readingcost.ts measured why): find with a search, then read the part. It never limits what a builder may read. */
export const READING_LINE = 'Reading code: start from the brief\'s "Start here" list, find what you need with grep or rg (-n), then read that range (Read with offset and limit, or sed -n); read a whole file only when you will edit it throughout. Read whatever the task needs: this is about where to look first, not how much.';

/** When to reach for the GPT media tools (mediatools.ts); in builder prompts, full and lean, only while Codex is signed in. */
export const MEDIA_LINE = 'GPT media tools (load through tool search): inspect_media to judge a visual result or compare renders (screenshots, renders, video as frames), make_image for mockups or art you then post with post_preview.';
export const mediaLines = (): string[] => (gptAvailable() ? [MEDIA_LINE] : []);

export const LEAN_CUTS = [
  'Worklist style (outcome-phrased steps, TodoWrite); report_status guidance beyond Done when ticks',
  'post_preview rules (compare and guide kinds, versions under one key, recipes, pinning); Show, don\'t tell; marked-up images; Sites; Test builds',
  'ask_user rules (final requests, batching, replaces, kind action with steps)',
  'log_journal and list_docs usage text, the Spec-decision procedure; list_attachments',
  'Subagents section (fan-out, tiers, briefs); Working with the director (when to consult)',
  'Long commands section (estimates, progress lines, supervision limits, queue rules)',
  'Disk space section; Checks and Dashboards sections; the hosts section; the knowledge preamble beyond its notes',
  'Keep it short (report style); the stock role paragraph that repeats the brief',
];
