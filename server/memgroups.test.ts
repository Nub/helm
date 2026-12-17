import { SCRATCH } from './testenv.ts';
// The runner's memory apart from its agents' (memgroups.ts), on a folder standing in for a delegated cgroup: the runner
// moves into runner/ with memory.low, everything else into agents/, the memory controller is handed down, and the sweep
// moves the runner's children out. A real cgroup: server/checks/memgroups-real.ts. `node --test server/memgroups.test.ts`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const mg = await import('./memgroups.ts');
const linux = process.platform === 'linux';

function fakeUnit(name: string, controllers = 'cpu memory pids', procs = '100\n200\n') {
  const unit = join(SCRATCH, 'memgroups', name);
  rmSync(unit, { recursive: true, force: true });
  mkdirSync(unit, { recursive: true });
  writeFileSync(join(unit, 'cgroup.controllers'), controllers);
  writeFileSync(join(unit, 'cgroup.procs'), procs);
  writeFileSync(join(unit, 'cgroup.subtree_control'), '');
  return unit;
}
const read = (f: string) => readFileSync(f, 'utf8');

test('sizes in systemd syntax', () => {
  assert.equal(mg.parseSize('2G'), 2 * 1024 ** 3);
  assert.equal(mg.parseSize('512M'), 512 * 1024 ** 2);
  assert.equal(mg.parseSize('1.5G'), 1.5 * 1024 ** 3);
  assert.equal(mg.parseSize('1073741824'), 1073741824);
  assert.equal(mg.parseSize('10%'), null);
  assert.equal(mg.parseSize(undefined), null);
});

test('the unit splits: runner protected, the rest in agents', { skip: !linux }, () => {
  mg.resetMemoryGroups();
  const unit = fakeUnit('split');
  assert.equal(mg.setupMemoryGroups({ unit, self: 100, low: 1234 }), null);
  // A plain file keeps the last write: the last process moved into each group.
  assert.equal(read(join(unit, 'runner', 'cgroup.procs')), '100');
  assert.equal(read(join(unit, 'agents', 'cgroup.procs')), '200');
  assert.equal(read(join(unit, 'cgroup.subtree_control')), '+memory');
  assert.equal(read(join(unit, 'runner', 'memory.low')), '1234');
  assert.equal(mg.unitCgroupDir(), unit);
  assert.equal(mg.unitCgroupPath(), unit);
  // Idempotent: a second call keeps the first split.
  assert.equal(mg.setupMemoryGroups({ unit: fakeUnit('other'), self: 100 }), null);
  assert.equal(mg.unitCgroupDir(), unit);

  // A child of the runner starts in its group; the sweep moves it, never the runner.
  writeFileSync(join(unit, 'runner', 'cgroup.procs'), '100\n300\n');
  assert.equal(mg.sweepRunnerGroup(100), 1);
  assert.equal(read(join(unit, 'agents', 'cgroup.procs')), '300');
  assert.equal(mg.intoAgents(400), true);
  assert.equal(read(join(unit, 'agents', 'cgroup.procs')), '400');
  mg.resetMemoryGroups();
});

test('no memory controller, or no cgroup: nothing changes', { skip: !linux }, () => {
  mg.resetMemoryGroups();
  const unit = fakeUnit('nomem', 'cpu pids');
  assert.match(mg.setupMemoryGroups({ unit, self: 100 }) ?? '', /not delegated/);
  assert.equal(mg.intoAgents(200), false);
  assert.equal(mg.sweepRunnerGroup(100), 0);
  assert.match(mg.setupMemoryGroups({ unit: null }) ?? '', /no cgroup/);
});

test('not under a service, or in a test: startMemoryGroups leaves the cgroup alone', { skip: !linux }, () => {
  mg.resetMemoryGroups();
  const before = read('/proc/self/cgroup');
  mg.startMemoryGroups();
  assert.equal(read('/proc/self/cgroup'), before);
  assert.equal(mg.unitCgroupPath(), mg.ownCgroupPath());
});
