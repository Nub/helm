import '../testenv.ts';
// A real out-of-memory trial (oom.ts): this script stands in for the runner, under a memory cap like helm.service's,
// and starts a real Claude session the way runtime.ts does (agentSpawnOptions, memoryHooks). The agent runs a memory
// hog; the kernel kills it at the cap, this process keeps running, and the agent's result carries the memory line.
// Costs one short Haiku session. Run it in a capped unit of its own (the user manager needs the memory controller):
//   XDG_RUNTIME_DIR=/run/user/$UID systemd-run --user --wait --collect --pipe -p MemoryMax=1G -p MemorySwapMax=0 \
//     -p OOMPolicy=continue --setenv=PATH="$PATH" --setenv=HOME="$HOME" -d -- node server/checks/oom-real.ts
import { readFileSync } from 'node:fs';
import { query } from '@anthropic-ai/claude-agent-sdk';
import type { HookCallbackMatcher, Options } from '@anthropic-ai/claude-agent-sdk';

const oom = await import('../oom.ts');
const claude = process.env.HELM_OOM_CLAUDE || '/run/current-system/sw/bin/claude';
const cg = oom.ownCgroupDir();
const say = (s: string) => console.log(`[runner ${process.pid}] ${s}`);
say(`cgroup ${cg}, memory.max ${cg ? readFileSync(`${cg}/memory.max`, 'utf8').trim() : '?'}, my oom_score_adj ${oom.oomScoreOf()}`);

// The hooks as runtime.ts adds them; the failure hook's answer is logged as well.
const hooks = oom.memoryHooks();
const told: string[] = [];
const failure: HookCallbackMatcher[] = hooks.PostToolUseFailure.map((m) => ({
  ...m,
  hooks: m.hooks.map((h) => async (...a: Parameters<typeof h>) => {
    const r = await h(...a);
    const line = (r as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput?.additionalContext;
    say(`Bash failed: ${String((a[0] as { error?: string }).error ?? '').split('\n')[0]}; hook adds: ${line ?? '(nothing)'}`);
    if (line) told.push(line);
    return r;
  }),
}));

const hog = `node -e 'const a=[];for(;;){a.push(Buffer.alloc(1<<24,1))}'`;
const q = query({
  prompt: `Run this exact command once with the Bash tool, in the foreground: ${hog}\nThen reply with two lines: the first line of the tool's error, and any line starting with "Helm:" that you were given after it, word for word.`,
  options: {
    pathToClaudeCodeExecutable: claude,
    model: 'haiku',
    cwd: process.cwd(),
    permissionMode: 'bypassPermissions',
    allowDangerouslySkipPermissions: true,
    settingSources: [],
    hooks: { PreToolUse: hooks.PreToolUse, PostToolUse: hooks.PostToolUse, PostToolUseFailure: failure },
    ...(oom.agentSpawnOptions() as Partial<Options>),
  },
});
for await (const m of q) {
  if (m.type === 'system' && m.subtype === 'init') say(`Claude started; its oom_score_adj: ${(() => { try { return readFileSync(`/proc/${process.pid}/task/${process.pid}/children`, 'utf8').trim().split(/\s+/).map((p) => `${p}=${oom.oomScoreOf(Number(p))}`).join(' '); } catch { return '?'; } })()}`);
  if (m.type === 'assistant') for (const b of m.message.content) if (b.type === 'text') say(`agent says: ${b.text}`);
}
const ev = cg ? readFileSync(`${cg}/memory.events`, 'utf8').replace(/\n/g, ' ') : '';
say(`still running; memory.events: ${ev}`);
say(told.length ? 'PASS: the hog was killed at the cap, the runner kept running, the agent was told it was killed for memory' : 'FAIL: no memory line');
process.exit(told.length ? 0 : 1);
