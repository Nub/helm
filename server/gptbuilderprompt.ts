/**
 * What a GPT builder is told on top of Helm's builder prompt (gptbuildersession.ts): the prompt was written for Claude
 * Code, so the tools it names map to Codex's here.
 */
export const GPT_PROMPT = `# Running on GPT

You run on GPT through Codex, not Claude Code. Helm's own tools (worklist, report_status, post_preview, note_discovery, note_knowledge, ask_manager, complete_task and the rest) are the MCP server "helm": call them the same way the text above names them. Where it names Claude Code tools, use yours: Bash is your shell command tool, Read/Edit/Write are reading files and applying patches. You have no subagents (Agent), no background commands or Monitor, and no ToolSearch: run commands directly and keep long ones bounded. Helm decides on each command you run that Codex does not know to be safe, by the project's permission rules; a declined command was refused by those rules, so do not retry it verbatim.`;
