// Nothing a prompt trial starts outlives it (prompttrial.ts, arm.ts). Each arm runs in a process group of its own and
// with PROMPTTRIAL_ARM=<marker> in its environment, which its builders, their shells and the scratch Helms they start
// inherit (helm-ui-check passes it on). When the arm ends, or the trial is stopped, the group and every process still
// carrying the marker are killed, even ones that left the group (setsid, detached).
import { readdirSync, readFileSync } from 'node:fs';

export const ARM_VAR = 'PROMPTTRIAL_ARM';

/** Kill every process here whose environment has PROMPTTRIAL_ARM=marker (but `except`). Returns how many. */
export function killMarked(marker: string, except = process.pid): number {
  const want = `${ARM_VAR}=${marker}`;
  let n = 0;
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name) || Number(name) === except) continue;
    try {
      if (!readFileSync(`/proc/${name}/environ`, 'utf8').split('\0').includes(want)) continue;
      process.kill(Number(name), 'SIGKILL');
      n++;
    } catch {}
  }
  return n;
}

const running = new Map<string, number>();

/** Stop one arm: its process group, then whatever carries its marker. */
export function stopArm(marker: string, pid = running.get(marker)) {
  running.delete(marker);
  if (pid) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {}
  }
  return killMarked(marker);
}

/** An arm started (detached, so `pid` leads its group): stopped with the trial if it is still running then. */
export function trackArm(marker: string, pid: number) {
  running.set(marker, pid);
}

// The trial ends or is stopped (testenv turns SIGINT, SIGTERM and SIGHUP into an exit): every arm still running goes.
process.on('exit', () => {
  for (const marker of [...running.keys()]) stopArm(marker);
});
