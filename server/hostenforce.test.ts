import { SCRATCH } from './testenv.ts';
// GPU leases enforced by observation (hostenforce.ts): real processes here, marked as an agent's by HELM_AGENT_ID (as
// runtime.ts marks every agent's process), get the lease when it is free, are paused (SIGSTOP) and queued when it is
// taken and resumed (SIGCONT) on the grant; processes that are not an agent's are never claimed or paused.
// `node --test server/hostenforce.test.ts` (Linux: reads /proc).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';

const db = await import('./db.ts');
const structure = await import('./structure.ts');
const runtime = await import('./runtime.ts');
const tasks = await import('./tasks.ts');
const hosts = await import('./hosts.ts');
const enforce = await import('./hostenforce.ts');
const jobs = await import('./hostjobs.ts');
import type { HostStats } from './hoststats.ts';

const USER = { author: 'user' as const, name: 'You' };
const notes: { to: string; text: string }[] = [];
hosts.onHostNote((to, text) => void notes.push({ to, text }));
const launched: import('./hostsupervise.ts').StartJob[] = [];
jobs.setLaunch((j) => void launched.push(j));

const local = hosts.localHost();
hosts.setHostResources(local.id, [{ name: 'gpu', slots: 1 }]);

function builder(name: string) {
  const id = db.newId('pr');
  const s = structure.defaultStructure();
  db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', id, name, SCRATCH, 'Build', 'auto', JSON.stringify(s), db.now(), db.now());
  const p = db.get('SELECT * FROM projects WHERE id = ?', id)!;
  const b = runtime.createAgent(p, runtime.rootAgent(p), s.roles.find((r) => r.id === 'builder')!, `Builder ${name}`, 'Render.');
  const t = tasks.createTask(id, { title: `Render ${name}`, state: 'active', origin: 'director', description: 'Render.', driver_agent_id: b.id } as any, USER);
  db.run("UPDATE agents SET task_id = ?, status = 'working' WHERE id = ?", t.id, b.id);
  return db.get('SELECT * FROM agents WHERE id = ?', b.id)!;
}

const kids: ChildProcess[] = [];
const pids: number[] = [];
after(() => {
  for (const p of pids) {
    try {
      process.kill(p, 'SIGKILL');
    } catch {}
  }
});

/** A long-lived process standing in for a GPU program: an agent's (HELM_AGENT_ID set on its shell) or not. */
function program(agentId: string | null, viaShell = false): Promise<number> {
  const env = { PATH: process.env.PATH, ...(agentId ? { HELM_AGENT_ID: agentId } : {}) };
  // viaShell: the agent's shell starts a child that drops the variable (the parent chain still leads to the agent).
  const child = viaShell
    ? spawn('bash', ['-c', `env -u HELM_AGENT_ID tail -f /dev/null > /dev/null 2>&1 & echo $!; wait`], { env, stdio: ['ignore', 'pipe', 'ignore'] })
    : spawn('tail', ['-f', '/dev/null'], { env, stdio: 'ignore' });
  kids.push(child);
  child.unref();
  if (!viaShell) {
    pids.push(child.pid!);
    return Promise.resolve(child.pid!);
  }
  return new Promise((res) =>
    child.stdout!.once('data', (d) => {
      const pid = Number(String(d).trim());
      pids.push(pid, child.pid!);
      (child.stdout as unknown as { unref?: () => void }).unref?.();
      res(pid);
    }),
  );
}

const state = (pid: number) => {
  const s = readFileSync(`/proc/${pid}/stat`, 'utf8');
  return s.slice(s.lastIndexOf(')') + 2)[0];
};
async function waitState(pid: number, want: string) {
  for (let i = 0; i < 100 && state(pid) !== want; i++) await new Promise((r) => setTimeout(r, 10));
  return state(pid);
}
const stats = (procs: { pid: number; name: string }[]): HostStats => ({ cpu: 90, load: '', cpus: 8, mem: null, disk: null, gpus: [{ util: 100, mem: { used: 8 << 30, total: 10 << 30 } }], gpu_procs: procs.map((p) => ({ ...p, mem: 6000 })) });
const gpuClaim = (agentId: string) => db.get('SELECT * FROM host_claims WHERE agent_id = ? AND host_id = ? AND resource = ?', agentId, local.id, 'gpu');

test('an agent\'s unclaimed GPU process gets the lease when free; another agent\'s is paused, queued, then resumed on the grant', async () => {
  const a = builder('a');
  const b = builder('b');
  const pa = await program(a.id, true);
  const pu = await program(null);
  assert.equal(enforce.localOwner(pa), a.id, 'found through the parent chain');
  assert.equal(enforce.localOwner(pu), null);

  enforce.enforceLocal(local.id, stats([{ pid: pa, name: 'solari_capture' }, { pid: pu, name: 'blender' }]));
  const ca = gpuClaim(a.id);
  assert.ok(ca && ca.auto === 1, 'auto claim for the free GPU');
  assert.match(notes.filter((n) => n.to === a.id).at(-1)!.text, /solari_capture \(pid \d+\), yours, runs on .* GPU and you held no lease/);
  assert.ok(db.get('SELECT 1 FROM gpu_programs WHERE project_id = ? AND host_id = ? AND name = ?', a.project_id, local.id, 'solari_capture'), 'the program is remembered');
  // Told once: the next round renews quietly.
  const told = notes.length;
  enforce.enforceLocal(local.id, stats([{ pid: pa, name: 'solari_capture' }, { pid: pu, name: 'blender' }]));
  assert.equal(notes.length, told);

  const pb = await program(b.id);
  enforce.enforceLocal(local.id, stats([{ pid: pa, name: 'solari_capture' }, { pid: pb, name: 'train' }, { pid: pu, name: 'blender' }]));
  assert.equal(await waitState(pb, 'T'), 'T', 'paused');
  assert.equal(gpuClaim(b.id), undefined);
  assert.ok(db.get("SELECT 1 FROM resource_queue WHERE agent_id = ? AND resource = 'gpu' AND activity LIKE '%paused by Helm%'", b.id), 'queued');
  assert.match(notes.filter((n) => n.to === b.id).at(-1)!.text, /Helm paused it \(SIGSTOP\) and queued you/);
  assert.notEqual(state(pu), 'T', 'the user\'s process is never paused');
  assert.notEqual(state(pa), 'T');

  // A's program ends: its lease ends, B is granted and resumed.
  enforce.enforceLocal(local.id, stats([{ pid: pb, name: 'train' }, { pid: pu, name: 'blender' }]));
  assert.equal(gpuClaim(a.id), undefined, 'the lease Helm took ends with its process');
  assert.ok(gpuClaim(b.id), 'granted');
  assert.notEqual(await waitState(pb, 'S'), 'T', 'resumed');
  assert.match(notes.filter((n) => n.to === b.id).at(-1)!.text, /Your turn on .* GPU: Helm resumed train/);
  assert.equal(notes.filter((n) => n.to === b.id && /Start the job/.test(n.text)).length, 0, 'no "start the job" note');
  hosts.releaseAgentClaims(b.id);
});

test('processes that are not a live agent\'s are never claimed or paused', async () => {
  const holder = builder('holder');
  hosts.claimHost(holder.id, local.id, 'Rendering', false, { resource: 'gpu' });
  const ended = builder('ended');
  db.run("UPDATE agents SET status = 'closed' WHERE id = ?", ended.id);
  const user = await program(null);
  const orphan = await program(ended.id);
  const stranger = await program('agent_not_in_this_helm');
  enforce.enforceLocal(local.id, stats([{ pid: user, name: 'blender' }, { pid: orphan, name: 'old' }, { pid: stranger, name: 'x' }, { pid: process.pid, name: 'node' }]));
  for (const p of [user, orphan, stranger]) assert.notEqual(state(p), 'T');
  assert.equal(db.all("SELECT 1 FROM host_claims WHERE resource = 'gpu' AND agent_id != ?", holder.id).length, 0);
  assert.equal(db.all("SELECT 1 FROM resource_queue WHERE resource = 'gpu'").length, 0);
  assert.equal(db.all('SELECT 1 FROM gpu_enforced').length, 0);
  hosts.releaseAgentClaims(holder.id);
});

test('simpleCommands: programs as the shell runs them; quoted text and heredoc bodies are data', () => {
  const progs = (c: string) => enforce.simpleCommands(c).map((s) => s.program);
  assert.deepEqual(progs('cd /w && CUDA_VISIBLE_DEVICES=0 timeout 60 ./bench --gpu | tee out.log; git status'), ['cd', './bench', 'tee', 'git']);
  assert.deepEqual(progs(`ssh zgamer 'nvidia-smi; ./run_gpu.ps1'`), ['ssh']);
  assert.deepEqual(progs(`cat > notes.md <<'EOF'\n./target/release/capture --gpu\nnvidia-smi\nEOF\nls`), ['cat', 'ls']);
  assert.deepEqual(progs('env -u X FOO=1 nice -n 5 python3 render.py 2>&1 >/dev/null'), ['python3']);
  assert.equal(enforce.editsFiles(`cat > notes.md <<'EOF'\nx\nEOF`), true);
  assert.equal(enforce.editsFiles(`sed -i 's/a/b/' f.rs`), true);
  assert.equal(enforce.editsFiles('git commit -m x'), true);
  assert.equal(enforce.editsFiles('cargo build --release 2>&1 | tail -5'), false);
  assert.equal(enforce.editsFiles('./bench > /tmp/bench.log 2>&1'), false);
  assert.equal(enforce.editsFiles(`./bench --label 'a > b'`), false);
});

test('jobGate parks only known GPU launches here: never file, text, git or ssh commands, never by words', () => {
  const a = builder('gate');
  const gamer = hosts.createHost({ name: `zgamer${a.id.slice(-4)}`, ssh_target: `me@zgamer${a.id.slice(-4)}.local`, purpose: 'gpu', notes: '', exclusive: 0 });
  hosts.setHostResources(gamer.id, [{ name: 'gpu', slots: 1 }]);
  hosts.attachHost(a.project_id, gamer.id);
  const wants = (c: string) => enforce.wantsGpu(c, local.id, a.project_id);
  for (const c of [
    'cp a.rs b.rs', `sed -i 's/gpu/GPU/' src/gpu.rs`, 'cat smaa.wgsl', 'rg nvidia-smi', 'git commit -m "gpu: smaa"', 'nvidia-smi',
    './scripts/check_gpu_3080.sh', 'bash /w/bevy/run_3080.sh', 'cargo build --features vulkan', 'cargo run --release',
  ]) assert.equal(wants(c), false, c);
  assert.equal(enforce.wantsGpu(`ssh ${gamer.name} 'CUDA_VISIBLE_DEVICES=0 ./bench'`, gamer.id, a.project_id), false, 'another host: its own lease applies there');
  assert.equal(wants('CUDA_VISIBLE_DEVICES=0 ./bench'), true, 'a GPU setting on a launch');
  assert.equal(wants('CUDA_VISIBLE_DEVICES=0 git status'), false);

  // A program of the project seen on the GPU: known from then on, and only it (no sticky gating of the agent).
  enforce.gpuProgramSeen(a.project_id, local.id, 'solari_capture');
  enforce.gpuProgramSeen(a.project_id, local.id, 'nvidia-smi');
  assert.equal(wants('./target/release/solari_capture --frames 10'), true);
  assert.equal(wants('cargo run --release --bin solari_capture'), true, 'the project\'s run command, once it has a GPU program');
  assert.equal(wants('./scripts/lint.sh'), false, 'everything else still runs');
  assert.equal(wants('nvidia-smi'), false, 'a GPU query is never remembered');
  assert.equal(wants('ls target && git log -1'), false);
  const other = builder('other');
  assert.equal(enforce.wantsGpu('./target/release/solari_capture', local.id, other.project_id), false, 'per project');

  // Through jobGate: while another agent holds the GPU, file and ssh commands run; a known launch parks.
  const holder = builder('holder');
  assert.equal(jobs.jobGate(holder, { command: 'CUDA_VISIBLE_DEVICES=0 ./train', run_in_background: true }, 'h1', '/w/h'), null);
  assert.ok(gpuClaim(holder.id), 'claimed for it');
  for (const c of ['cp a b', `sed -i 's/x/y/' f`, 'git status', `ssh ${gamer.name} nvidia-smi`, 'nvidia-smi', './scripts/lint.sh']) {
    assert.equal(jobs.jobGate(a, { command: c }, db.newId('t'), '/w/a'), null, c);
  }
  assert.match(jobs.jobGate(a, { command: './target/release/solari_capture', run_in_background: true }, 'g2', '/w/a') ?? '', /^Parked, not refused: .* GPU is taken/);
  // Queued for the GPU, the agent's other commands still run.
  assert.equal(jobs.jobGate(a, { command: './scripts/lint.sh' }, 'g3', '/w/a'), null, 'no sticky gating while queued');
  hosts.releaseAgentClaims(a.id);
  hosts.releaseAgentClaims(holder.id);
});

test('a parked command runs as given: its folder, its full text (a long heredoc intact), the agent\'s environment; or it is not parked', () => {
  const holder = builder('holder2');
  const b = builder('parker');
  assert.equal(jobs.jobGate(holder, { command: 'CUDA_VISIBLE_DEVICES=0 ./train', run_in_background: true }, 'p1', '/w/h'), null);
  const body = Array.from({ length: 400 }, (_, i) => `line ${i}: ${'x'.repeat(20)}`).join('\n');
  const command = `CUDA_VISIBLE_DEVICES=0 ./render --scene - <<'EOF'\n${body}\nEOF`;
  assert.ok(command.length > 8000);
  assert.match(jobs.jobGate(b, { command, run_in_background: true, description: 'render' }, 'p2', '/w/b-wt/task') ?? '', /^Parked, not refused: .* in \/w\/b-wt\/task with your shell's environment/);
  assert.equal(db.get("SELECT command FROM parked_commands WHERE agent_id = ? AND state = 'parked'", b.id)?.command, command, 'stored in full');

  // Edits, and commands whose folder Helm does not know, are not deferred: the agent keeps its place and retries.
  const edit = jobs.jobGate(b, { command: 'CUDA_VISIBLE_DEVICES=0 ./render > frame.png', run_in_background: true }, 'p3', '/w/b-wt/task') ?? '';
  assert.match(edit, /^Queued: retry when granted\. .* it changes files/);
  assert.match(jobs.jobGate(b, { command: 'CUDA_VISIBLE_DEVICES=0 ./render', run_in_background: true }, 'p4', undefined) ?? '', /^Queued: retry when granted\. .* does not know the folder/);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM parked_commands WHERE agent_id = ? AND state = 'parked'", b.id)?.n, 1, 'only the first was parked');

  // The holder lets go: Helm runs the parked command exactly as given.
  launched.length = 0;
  hosts.releaseAgentClaims(holder.id);
  const run = launched.find((j) => j.agentId === b.id);
  assert.ok(run, 'started on grant');
  assert.equal(run!.command, command, 'the full text, heredoc intact');
  assert.equal(run!.cwd, '/w/b-wt/task', 'the agent\'s folder, not the main checkout');
  assert.equal(run!.env?.HELM_AGENT_ID, b.id, 'the agent\'s shell environment');
  assert.equal(run!.env?.PATH, process.env.PATH);
  hosts.releaseAgentClaims(b.id);
});

const rulestore = await import('./rulestore.ts');
const applied = (projectId: string, name: string) => Number(db.get('SELECT refusals FROM project_rules WHERE project_id = ? AND name = ?', projectId, name)?.refusals ?? -1);

test('a project\'s gpu and light patterns (Setup › Rules) change what is parked', () => {
  const holder = builder('holder3');
  const a = builder('patterns');
  assert.equal(jobs.jobGate(holder, { command: 'CUDA_VISIBLE_DEVICES=0 ./train', run_in_background: true }, 'r1', '/w/h'), null);
  const gate = (c: string) => jobs.jobGate(a, { command: c, run_in_background: true }, db.newId('t'), '/w/a');
  // Before: a GPU setting parks, a project bench is unknown and runs.
  assert.match(gate('CUDA_VISIBLE_DEVICES=0 ./scripts/windows/check.sh') ?? '', /^Parked/);
  assert.equal(gate('./bench-gpu --frames 3'), null);
  db.run("DELETE FROM parked_commands WHERE agent_id = ?", a.id);

  const base = { reason: 'r' };
  assert.ok('rule' in rulestore.saveRule(a.project_id, { ...base, name: 'remote', kind: 'light', paths: ['scripts/windows/**', 'ssh *'] }, 'You'));
  assert.ok('rule' in rulestore.saveRule(a.project_id, { ...base, name: 'bench', kind: 'gpu', paths: ['./bench-gpu *'] }, 'You'));
  assert.match((rulestore.saveRule(a.project_id, { ...base, name: 'all', kind: 'light', paths: ['*'] }, 'You') as any).error, /narrower/);
  assert.match((rulestore.saveRule(a.project_id, { ...base, name: 'dup', kind: 'gpu', paths: ['ssh *'] }, 'You') as any).error, /Too close/);

  assert.equal(gate('CUDA_VISIBLE_DEVICES=0 ./scripts/windows/check.sh'), null, 'light: not parked');
  assert.ok(rulestore.globMatchesCommand('scripts/windows/**', 'bash', ['-x', 'scripts/windows/check.sh']), 'a script run by an interpreter');
  assert.equal(gate('cd /w/a && ./scripts/windows/run.sh --x'), null);
  assert.equal(applied(a.project_id, 'remote'), 2);
  assert.match(gate('./bench-gpu --frames 3') ?? '', /^Parked, not refused: .* GPU is taken/, 'gpu: parked behind the holder');
  assert.equal(applied(a.project_id, 'bench'), 1);
  assert.match(gate('CUDA_VISIBLE_DEVICES=0 ./scripts/windows/x.sh && CUDA_VISIBLE_DEVICES=0 ./train') ?? '', /^Parked/, 'only a wholly light command is freed');
  assert.ok(rulestore.globMatchesCommand('ssh *', 'ssh', ['me@zgamer.local', './run --x']));
  assert.ok(!rulestore.globMatchesCommand('scripts/windows/**', 'cat', ['scripts/windows/a.sh']), 'an argument of another program is not the script');
  assert.match(rulestore.rulesPrompt(a.project_id, false), /bench: commands matching \.\/bench-gpu \* are GPU launches/);
  hosts.releaseAgentClaims(a.id);
  hosts.releaseAgentClaims(holder.id);
});

test('HELM_RESOURCE=none skips the GPU queue and is logged; a GPU process from it is still caught', async () => {
  const holder = builder('holder4');
  const a = builder('marker');
  assert.equal(jobs.jobGate(holder, { command: 'CUDA_VISIBLE_DEVICES=0 ./train', run_in_background: true }, 'm1', '/w/h'), null);
  const parked = jobs.jobGate(a, { command: 'CUDA_VISIBLE_DEVICES=0 ./capture', run_in_background: true }, 'm2', '/w/a') ?? '';
  assert.match(parked, /If this command never uses the GPU, run it again with HELM_RESOURCE=none/);
  hosts.releaseHost(a.id, local.id);
  const marked = 'HELM_RESOURCE=none CUDA_VISIBLE_DEVICES=0 ./capture --frames 3';
  assert.equal(jobs.jobGate(a, { command: marked, run_in_background: true }, 'm3', '/w/a'), null, 'not parked');
  assert.equal(gpuClaim(a.id), undefined, 'no GPU lease');
  const marks = rulestore.gpuMarks(a.project_id);
  assert.equal(marks.length, 1);
  assert.equal(marks[0].command, marked);
  assert.equal(marks[0].caught_at, null);

  // It lied: its process turns up on the GPU, is paused and queued like any other, and the mark is caught.
  const pid = await program(a.id);
  enforce.enforceLocal(local.id, stats([{ pid, name: 'capture' }]));
  assert.equal(await waitState(pid, 'T'), 'T', 'paused');
  assert.match(notes.filter((n) => n.to === a.id).at(-1)!.text, /You marked it HELM_RESOURCE=none, but it uses the GPU/);
  const caught = rulestore.gpuMarks(a.project_id)[0];
  assert.ok(caught.caught_at, 'logged as wrong');
  assert.match(String(caught.caught_name), /capture \(pid \d+\)/);
  process.kill(pid, 'SIGCONT');
  enforce.enforceLocal(local.id, stats([]));
  hosts.releaseAgentClaims(a.id);
  hosts.releaseAgentClaims(holder.id);
});

test('an agent waiting for this GPU is told at once of a free GPU on another host', async () => {
  const holder = builder('holder5');
  const a = builder('elsewhere');
  const far = hosts.createHost({ name: `farbox${a.id.slice(-4)}`, ssh_target: `me@farbox${a.id.slice(-4)}.local`, purpose: 'gpu', notes: '', exclusive: 0 });
  hosts.setHostResources(far.id, [{ name: 'gpu', slots: 1 }]);
  hosts.attachHost(a.project_id, far.id);
  assert.equal(jobs.jobGate(holder, { command: 'CUDA_VISIBLE_DEVICES=0 ./train', run_in_background: true }, 'e1', '/w/h'), null);
  const gate = () => jobs.jobGate(a, { command: 'CUDA_VISIBLE_DEVICES=0 ./render', run_in_background: true }, db.newId('t'), '/w/a') ?? '';
  // Offline: not offered.
  assert.doesNotMatch(gate(), /Free now/);
  hosts.releaseHost(a.id, local.id);
  db.run("UPDATE hosts SET check_state = 'online' WHERE id = ?", far.id);
  const told = gate();
  assert.match(told, /^Parked, not refused/);
  assert.match(told, new RegExp(`Free now: ${far.name} GPU \\(.*me@farbox.*\\)\\. If the job can run there, run it there instead: .*host_workspace.*HELM_RESOURCE=gpu HELM_HOST=${far.name}`));
  hosts.releaseHost(a.id, local.id);

  // A process of the agent paused for this GPU: the note says so too. Held there: no longer offered.
  const pid = await program(a.id);
  enforce.enforceLocal(local.id, stats([{ pid, name: 'render' }]));
  assert.equal(await waitState(pid, 'T'), 'T');
  assert.match(notes.filter((n) => n.to === a.id).at(-1)!.text, new RegExp(`Helm paused it .*Free now: ${far.name} GPU`));
  process.kill(pid, 'SIGCONT');
  enforce.enforceLocal(local.id, stats([]));
  hosts.releaseAgentClaims(a.id);
  const other = builder('farholder');
  hosts.attachHost(other.project_id, far.id);
  hosts.claimHost(other.id, far.id, 'Rendering', false, { resource: 'gpu' });
  assert.doesNotMatch(gate(), /Free now/);
  hosts.releaseAgentClaims(a.id);
  hosts.releaseAgentClaims(other.id);
  hosts.releaseAgentClaims(holder.id);
});

