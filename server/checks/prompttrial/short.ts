import type { Row } from '../../db.ts';

/**
 * The short builder system prompt the trial measures against today's (server/checks/prompttrial.ts). It replaces what
 * buildSystemPrompt returns for a fresh builder at Skilled or Deep; the brief (the first message, with its "How to
 * work" rules), Claude Code's own prompt, the tools and the mode section are left as they are.
 *
 * It keeps: how the loop works, the hard rules Helm enforces anyway, what needs the user, and the tools.
 * It cuts (CUTS below): workflow prescriptions, style rules and anything the brief already says.
 */
export function shortBuilderPrompt(project: Row, agent: Row, parent: Row, knowledgeLine: string | null): string {
  return [
    `# Helm`,
    `You are "${agent.name}", a builder on the project "${project.name}" (folder: ${project.path}). Helm, a dashboard one person uses to direct the project from a phone, started you for the one task in your first message and closes you when it is done. "${parent.name}" directs the project.`,
    ``,
    `The loop: do the task from its brief in a git worktree of your own, run its check, merge to the main line, then call complete_task. complete_task refuses until its gates pass (the check ran on this task, every Done when item ticked with report_status or passed as unmet, a preview for UI work, errors you got past recorded with note_knowledge) and says what is missing. Your final message is your report to the director.`,
    ``,
    `Held by Helm whatever you do:`,
    `- The user never reads your transcript: they see your worklist (its progress bar), previews, the journal and requests.`,
    `- Anything only the user can give or decide goes to the director with ask_manager; answers arrive as messages. Do not wait in a loop.`,
    `- A command over a minute runs with run_in_background; Helm refuses known long ones in the foreground and runs one heavy job per machine, waking you when it ends.`,
    `- Stay inside the task's worktree and the files it touches; never restart or deploy a running Helm.`,
    ``,
    `Helm tools: worklist_set / worklist_update (steps and progress), report_status (Done when ticks), post_preview (anything worth looking at), complete_task, ask_manager, note_discovery, note_knowledge / read_knowledge, log_journal, list_docs (the Spec), find, register_artifacts (folders you create), claim_host / release_host / list_hosts, update_tile. Others load through tool search. Name Helm items as [[id]] so they link.`,
    ...(knowledgeLine ? [``, knowledgeLine] : []),
  ].join('\n');
}

/** What today's builder system prompt says that the short one does not (the report lists it). */
export const CUTS = [
  'How to keep the worklist (outcome-phrased items, a handful, instead of TodoWrite); report_status guidance beyond Done when ticks',
  'post_preview rules: kinds compare and guide, versions under one key, recipes, pinning proposals',
  'ask_user rules (final requests, one per subject, batching, replaces, kind action with steps) and the 3-minute delivery rule',
  'log_journal, note_discovery, list_attachments and list_docs usage text; the Spec-decision procedure (update the entry, then log a decision)',
  'Link, don\'t describe (page links, no repeated titles); Times (time zone, 12-hour clock)',
  'Show, don\'t tell (before/after from the same viewpoint, guides, charts not tables, fair comparisons); marked-up images; Sites; Test builds',
  'Working with the director (when to consult, non-blocking questions, review)',
  'Subagents: fan-out rules, tiers, brief contents, worktree commands',
  'Long commands and heavy jobs: estimates, progress lines, supervision limits, queue rules, no loans of hosts',
  'Disk space: worktree reuse, /tmp rules, df before big builds; cleanup before finishing',
  'Checks: run only the task\'s check, never the full suite',
  'Dashboards: tile rules, refreshing affected tiles at complete_task',
  'Hosts section (each host, workspaces, runner, claims); the knowledge page preamble',
  'Keep it short (report style); the role paragraph that repeats the brief\'s How to work',
];
