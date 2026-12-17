import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import type { HookCallbackMatcher } from '@anthropic-ai/claude-agent-sdk';
import { intoAgents, unitCgroupDir } from './memgroups.ts';

export { ownCgroupDir } from './memgroups.ts';

/**
 * Out of memory: agents' builds are what the kernel kills, not Helm (Spec: Memory).
 *
 * - Victims marked: every agent's Claude process gets oom_score_adj AGENT_OOM_SCORE_ADJ as it is spawned
 *   (runtime.ts, through the SDK's onProcessSpawned), and so does every command Helm runs for an agent on this machine
 *   (hostsupervise.ts unixStart). Children inherit it, and raising it needs no privilege, so builds, tests and tools
 *   are picked before the runner and the dashboard, which the NixOS module starts with a negative OOMScoreAdjust. Within
 *   the runner unit's memory cap (services.helm.memoryMax) the kernel picks by the same score.
 * - Told as such: a Bash command that died by SIGKILL while the machine or Helm's cgroup recorded an OOM kill, reached
 *   its memory cap, or earlyoom killed something, gets MEMORY_KILL_NOTE in its result (PostToolUseFailure, a background
 *   command's notification, a parked job's result).
 * - Killed before the kernel throttles everyone: the memory guard (reaper.ts) kills the largest agent command when Helm's
 *   cgroup sits at its memory.high; noteGuardKill makes a command that died of it get the same note.
 */

export const AGENT_OOM_SCORE_ADJ = 800;

export const MEMORY_KILL_NOTE =
  'Helm: this command was killed for memory (the machine or Helm\'s memory cap ran out). Retry it with fewer parallel jobs: `-j2` for make/ninja, `CARGO_BUILD_JOBS=2` for cargo, fewer test workers.';

/** Set a process's oom_score_adj (Linux only; false where it cannot, e.g. macOS or a process already gone). */
export function setOomScore(pid: number | undefined, value = AGENT_OOM_SCORE_ADJ): boolean {
  if (!pid || process.platform !== 'linux') return false;
  try {
    writeFileSync(`/proc/${pid}/oom_score_adj`, String(value));
    return true;
  } catch {
    return false;
  }
}

export function oomScoreOf(pid: number | 'self' = 'self'): number | null {
  try {
    return Number(readFileSync(`/proc/${pid}/oom_score_adj`, 'utf8').trim());
  } catch {
    return null;
  }
}

/** Shell line that raises the score of the shell running it (and so of what it starts); silent where there is no /proc. */
export const RAISE_OOM_SHELL = `{ echo ${AGENT_OOM_SCORE_ADJ} > /proc/self/oom_score_adj; } 2>/dev/null || true`;

export type MemSnapshot = { at: number; oomKills: number; cgroupOomKills: number; cgroupMax: number; guardKills?: number };

// Commands the memory guard (reaper.ts) killed: a Bash command that died of it gets the note like a kernel OOM kill.
let guardKills = 0;
export const noteGuardKill = () => void guardKills++;

function counter(text: string, key: string): number {
  const m = new RegExp(`(?:^|\\n)${key} (\\d+)`).exec(text);
  return m ? Number(m[1]) : 0;
}

/** The kernel's OOM kill count, and the unit's OOM kills and times it reached its memory.max (memory.events counts the
 * runner's and the agents' groups below it, server/memgroups.ts). */
export function memSnapshot(cgroupDir = unitCgroupDir()): MemSnapshot {
  const read = (f: string) => {
    try {
      return readFileSync(f, 'utf8');
    } catch {
      return '';
    }
  };
  const ev = cgroupDir ? read(`${cgroupDir}/memory.events`) : '';
  return { at: Date.now(), oomKills: counter(read('/proc/vmstat'), 'oom_kill'), cgroupOomKills: counter(ev, 'oom_kill'), cgroupMax: counter(ev, 'max'), guardKills };
}

/** Did the command's result say it ended by SIGKILL (137 = 128 + 9)? */
export function diedBySigkill(text: string): boolean {
  return /\bexit(?:ed with)? code:? 137\b/i.test(text) || /\bsignal:? 9\b|\bSIGKILL\b/.test(text) || /(?:^|\n)\S*:? ?line \d+: +\d+ Killed\b|(?:^|\n)Killed\s*$/m.test(text);
}

/** earlyoom (or the kernel) logged a kill since `since` ms; best effort: the journal may not be readable. */
function journalKillSince(since: number): boolean {
  if (process.platform !== 'linux') return false;
  try {
    const out = execFileSync('journalctl', ['-q', '--no-pager', '-o', 'cat', '-u', 'earlyoom', '--since', `@${Math.floor(since / 1000) - 1}`], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] });
    return /sending SIG(?:KILL|TERM)|killing process/i.test(out);
  } catch {
    return false;
  }
}

/** Memory ran out while the command ran: an OOM kill on the machine or in Helm's cgroup, its cap reached, or earlyoom. */
export function memoryRanOut(before: MemSnapshot, after: MemSnapshot = memSnapshot(), journal = journalKillSince): boolean {
  return after.oomKills > before.oomKills || after.cgroupOomKills > before.cgroupOomKills || after.cgroupMax > before.cgroupMax || (after.guardKills ?? 0) > (before.guardKills ?? 0) || journal(before.at);
}

/** The line for a command that ended with `text`, if it was killed for memory. */
export function memoryKillLine(text: string, before: MemSnapshot | undefined, after?: MemSnapshot, journal?: (since: number) => boolean): string | null {
  if (!before || !diedBySigkill(text)) return null;
  return memoryRanOut(before, after, journal) ? MEMORY_KILL_NOTE : null;
}

// Bash calls in flight: the snapshot taken as each started (PreToolUse), read when it ends.
const started = new Map<string, MemSnapshot>();

export function commandMemStart(id: string | undefined) {
  if (!id || process.platform !== 'linux') return;
  started.set(id, memSnapshot());
  if (started.size > 2000) started.delete(started.keys().next().value!);
}

/** At a command's end: the memory-kill line if it applies. The snapshot is dropped either way. */
export function commandMemEnd(id: string | undefined, text: string): string | null {
  if (!id) return null;
  const before = started.get(id);
  started.delete(id);
  return memoryKillLine(text, before);
}

/** A command that ended without failing: its snapshot is not needed. */
export const commandMemDrop = (id: string | undefined) => void (id && started.delete(id));

/** The query() options that raise an agent's Claude process and move it into the agents' memory group (runtime.ts,
 * server/memgroups.ts). onProcessSpawned is not in the SDK's typings: its local spawn calls it with the pid as soon as
 * the process exists, before Claude has started anything. */
export const agentSpawnOptions = () => ({
  onProcessSpawned: (pid: number) => {
    setOomScore(pid);
    intoAgents(pid);
  },
});

/** The SDK hooks that tell a Bash command killed for memory (runtime.ts adds them to the agent's own). */
export function memoryHooks(): { PreToolUse: HookCallbackMatcher[]; PostToolUse: HookCallbackMatcher[]; PostToolUseFailure: HookCallbackMatcher[] } {
  const idOf = (input: unknown, toolUseId: string | undefined) => toolUseId ?? (input as { tool_use_id?: string }).tool_use_id;
  return {
    PreToolUse: [{ matcher: 'Bash', hooks: [async (input, toolUseId) => {
      commandMemStart(idOf(input, toolUseId));
      return {};
    }] }],
    // A background command's launch succeeds: its snapshot stays for its notification (runtime.ts).
    PostToolUse: [{ matcher: 'Bash', hooks: [async (input, toolUseId) => {
      if ((input as { tool_input?: { run_in_background?: boolean } }).tool_input?.run_in_background !== true) commandMemDrop(idOf(input, toolUseId));
      return {};
    }] }],
    PostToolUseFailure: [{ matcher: 'Bash', hooks: [async (input, toolUseId) => {
      const line = commandMemEnd(idOf(input, toolUseId), String((input as { error?: string }).error ?? ''));
      return line ? { hookSpecificOutput: { hookEventName: 'PostToolUseFailure' as const, additionalContext: line } } : {};
    }] }],
  };
}
