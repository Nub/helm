import { SCRATCH } from './testenv.ts';
// Out of memory (oom.ts): an agent's Claude process, spawned by the SDK as runtime.ts does, and its children start with
// the raised oom_score_adj while Helm's own stays; a parked job's shell raises itself; a SIGKILL while memory ran out
// gets the "killed for memory" line, and only then. `node --test server/oom.test.ts`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import type { Options } from '@anthropic-ai/claude-agent-sdk';

const oom = await import('./oom.ts');
const { unixStart } = await import('./hostsupervise.ts');
const linux = process.platform === 'linux';
const dir = join(SCRATCH, 'oom');
mkdirSync(dir, { recursive: true });

test('an agent process and its children start raised; Helm stays', { skip: !linux }, async () => {
  const mine = oom.oomScoreOf();
  const out = join(dir, 'scores');
  // A stand-in for Claude: after a moment (Claude starts nothing at once either), its own score and a child's.
  const fake = join(dir, 'claude');
  writeFileSync(fake, `#!/usr/bin/env bash\nsleep 0.3\n{ cat /proc/self/oom_score_adj; bash -c 'cat /proc/self/oom_score_adj'; } > ${JSON.stringify(out)}\nexit 1\n`);
  chmodSync(fake, 0o755);
  const q = query({ prompt: 'hi', options: { pathToClaudeCodeExecutable: fake, cwd: dir, ...(oom.agentSpawnOptions() as Partial<Options>) } });
  try {
    for await (const _ of q) {
    }
  } catch {}
  assert.ok(existsSync(out), 'the stand-in ran');
  assert.deepEqual(readFileSync(out, 'utf8').trim().split('\n').map(Number), [oom.AGENT_OOM_SCORE_ADJ, oom.AGENT_OOM_SCORE_ADJ]);
  assert.equal(oom.oomScoreOf(), mine, "Helm's own score is unchanged");
});

test("a job Helm runs for an agent raises its own shell's score", { skip: !linux }, () => {
  const jd = join(dir, 'job');
  const script = unixStart(jd, dir, 'cat /proc/self/oom_score_adj');
  execFileSync('bash', ['-s'], { input: script });
  const deadline = Date.now() + 5000;
  while (!existsSync(join(jd, 'exit')) && Date.now() < deadline) execFileSync('sleep', ['0.05']);
  assert.equal(readFileSync(join(jd, 'log'), 'utf8').trim(), String(oom.AGENT_OOM_SCORE_ADJ));
});

test('killed for memory: SIGKILL while memory ran out, and only then', () => {
  const before = { at: Date.now(), oomKills: 3, cgroupOomKills: 0, cgroupMax: 0 };
  const no = () => false;
  const kill = 'Exit code 137\n   Compiling foo v0.1.0';
  assert.equal(oom.memoryKillLine(kill, before, { ...before, oomKills: 4 }, no), oom.MEMORY_KILL_NOTE);
  assert.equal(oom.memoryKillLine(kill, before, { ...before, cgroupOomKills: 1 }, no), oom.MEMORY_KILL_NOTE);
  assert.equal(oom.memoryKillLine(kill, before, { ...before, cgroupMax: 2 }, no), oom.MEMORY_KILL_NOTE);
  assert.equal(oom.memoryKillLine(kill, before, before, () => true), oom.MEMORY_KILL_NOTE, 'earlyoom logged a kill');
  assert.equal(oom.memoryKillLine(kill, before, before, no), null, 'a SIGKILL with memory to spare (a timeout, kill -9)');
  assert.equal(oom.memoryKillLine('Exit code 1\nerror[E0308]', before, { ...before, oomKills: 9 }, no), null, 'not a SIGKILL');
  assert.equal(oom.memoryKillLine(kill, undefined, { ...before, oomKills: 9 }, no), null, 'not seen starting');
  for (const t of ['failed with exit code 137', 'process didn\'t exit successfully: `rustc` (signal: 9, SIGKILL: kill)', 'x.sh: line 3:  4242 Killed                  cc1plus'])
    assert.ok(oom.diedBySigkill(t), t);
  assert.ok(/-j|CARGO_BUILD_JOBS/.test(oom.MEMORY_KILL_NOTE));
});
