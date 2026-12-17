import '../testenv.ts';
// A real run of the host-job supervisor (hostsupervise.ts) on scratch data: a short job that ends by itself, then a
// sleeping job taken through the stall path (the clock is moved past the silence window; the processes and SSH are
// real). `node server/checks/supervise-real.ts` runs on this machine; `node server/checks/supervise-real.ts
// user@host windows|linux|macos` on another one over SSH (BatchMode: its key must already be accepted).
import { execSync } from 'node:child_process';
import { join } from 'node:path';
import { SCRATCH } from '../testenv.ts';

const db = await import('../db.ts');
const hosts = await import('../hosts.ts');
const sup = await import('../hostsupervise.ts');
db.freezeClock();

const [target, platform = 'linux'] = process.argv.slice(2);
const host = target ? hosts.createHost({ name: 'real', ssh_target: target, purpose: 'check', notes: '', exclusive: 0, platform }) : hosts.localHost();
if (target) db.run('UPDATE hosts SET platform = ? WHERE id = ?', platform, host.id);
const windows = platform === 'windows' && !!target;
const ends: Record<string, import('../hostsupervise.ts').JobEnd> = {};
sup.onSupervised({ ended: (id, end) => void (ends[id] = end), warn: () => {} });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function job(name: string, command: string, until: (id: string) => boolean, stall = false) {
  const id = db.newId('job');
  const outFile = join(SCRATCH, `${id}.output`);
  console.log(`\n== ${name} on ${target ?? 'this machine'}: ${command}`);
  await sup.startSupervised({ id, projectId: 'p', agentId: 'a', host: db.get('SELECT * FROM hosts WHERE id = ?', host.id)!, command, cwd: '', filter: null, outFile, estimateMs: null, maxMs: null, retry: false, watchSilence: true });
  const row = () => db.get('SELECT * FROM host_jobs WHERE id = ?', id)!;
  console.log(`started: state ${row().state}, pid ${row().pid}`);
  for (let i = 0; i < 40 && !until(id); i++) {
    await sleep(1500);
    if (stall && row().state === 'running' && Number(row().offset) > 0) {
      console.log(`following: ${row().offset} bytes so far; moving the clock 6 min past the last sign of life`);
      db.advanceClock(6 * 60_000);
    }
    await sup.superviseTick();
  }
  const r = row();
  console.log(`state ${r.state}, reason ${r.reason}, exit ${r.exit_code}`);
  console.log(`output:\n${execSync(`cat ${JSON.stringify(outFile)}`, { encoding: 'utf8' }).trim()}`);
  if (ends[id]?.findings) console.log(`findings:\n${ends[id].findings}`);
  return r;
}

const normal = await job('A job that ends by itself', windows ? 'echo step 1 & ping -n 3 127.0.0.1 > nul & echo all done' : 'echo step 1; sleep 2; echo all done', (id) => !!ends[id]);
const tag = `${Date.now() % 100000}`;
const stalled = await job('A sleeping job (the stall path)', windows ? `echo started & ping -n ${600 + (Number(tag) % 100)} 127.0.0.1 > nul` : `echo started; sleep 6${tag}`, (id) => !!ends[id], true);
await sleep(1000);
const left = windows
  ? execSync(`ssh -o BatchMode=yes ${target} "tasklist /FI \\"IMAGENAME eq PING.EXE\\""`, { encoding: 'utf8' })
  : target
    ? execSync(`ssh -o BatchMode=yes ${target} 'pgrep -fl "[s]leep 6${tag}" || echo none'`, { encoding: 'utf8' })
    : execSync(`pgrep -fl "[s]leep 6${tag}" || echo none`, { encoding: 'utf8' });
console.log(`\nleft on the host after the stop:\n${left.trim()}`);
const ok = normal.reason === 'exit' && Number(normal.exit_code) === 0 && stalled.reason === 'stall';
console.log(ok ? '\nOK: normal job exited 0; the sleeping job was stopped as a stall.' : '\nFAILED');
sup.stopSupervising();
process.exit(ok ? 0 : 1);
