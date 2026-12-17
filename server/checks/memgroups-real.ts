import '../testenv.ts';
// The runner's memory apart from its agents' (memgroups.ts) in a real delegated cgroup: this script stands in for the
// runner. It splits its unit, a child it spawns lands in agents/ (at once through intoAgents, or by the sweep), and the
// runner's group keeps memory.low. Run it in a delegated unit of its own, like helm.service:
//   XDG_RUNTIME_DIR=/run/user/$UID systemd-run --user --wait --collect --pipe -p Delegate=memory -p MemoryHigh=2G \
//     --setenv=PATH="$PATH" -d -- node server/checks/memgroups-real.ts
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';

process.env.HELM_MEMGROUPS = '1';
process.env.HELM_RUNNER_MEMORY_LOW = '256M';
const mg = await import('../memgroups.ts');
const cgOf = (pid: number | 'self') => /0::(.*)/.exec(readFileSync(`/proc/${pid}/cgroup`, 'utf8'))![1];
let failed = 0;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) failed++;
};

const unit = cgOf('self');
console.log(`unit ${unit}`);
mg.startMemoryGroups();
check(cgOf('self') === `${unit}/runner`, `the runner is in ${cgOf('self')}`);
check(mg.unitCgroupPath() === unit, 'the unit is still known as the unit');
check(readFileSync(`/sys/fs/cgroup${unit}/runner/memory.low`, 'utf8').trim() === String(256 * 1024 ** 2), 'runner/memory.low is 256M');

const sleeper = (s: number) => spawn('sleep', [String(s)], { stdio: 'ignore' });
const a = sleeper(5);
mg.intoAgents(a.pid);
check(cgOf(a.pid!) === `${unit}/agents`, 'a child moved at spawn is in agents/');
const b = sleeper(5);
check(cgOf(b.pid!) === `${unit}/runner`, 'a child not moved starts in runner/');
await new Promise((r) => setTimeout(r, 1200));
check(cgOf(b.pid!) === `${unit}/agents`, 'the sweep moved it to agents/');
// A process moved before it forks: its children start with it (the shell waits a moment before forking).
const c = spawn('sh', ['-c', 'sleep 0.3; sleep 5 & echo $!; wait'], { stdio: ['ignore', 'pipe', 'ignore'] });
mg.intoAgents(c.pid);
const grand = Number(await new Promise<string>((r) => c.stdout.once('data', (d) => r(String(d).trim()))));
check(cgOf(grand) === `${unit}/agents`, 'its own children start in agents/');
check(readFileSync(`/sys/fs/cgroup${unit}/memory.events`, 'utf8').includes('high'), 'the unit memory.events is readable');

for (const p of [a, b, c]) p.kill();
mg.stopMemoryGroups();
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
