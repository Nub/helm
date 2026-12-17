import { mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR } from './config.ts';
import { all, get, newId, now, run } from './db.ts';
import type { Row } from './db.ts';
import { commandRuleGate, queueRuleApplied } from './rulestore.ts';
import { bashCheck, commandEnded, commandRefused, estimateMs, jobSpec, leasesHeld, needsClaim, pollProgress } from './commands.ts';
import { claimHost, endLease, freeElsewhere, HEAVY, localHost, onParkedJobs, projectHosts, queuePlace, resourceLabel, taskQueue } from './hosts.ts';
import { cancelSupervised, ceilingFor, isSupervised, onSupervised, recoverSupervised, silenceFor, startSupervised, startSupervising, stopSupervising } from './hostsupervise.ts';
import type { JobEnd, StartJob } from './hostsupervise.ts';
import { checkEnv } from './projectchecks.ts';
import { sharedBuildEnv } from './sharedbuild.ts';
import { compileCacheEnv } from './compilecache.ts';
import { getAgent, getProject, touchProject } from './store.ts';
import { editsFiles, lightRule, noteNoGpuMark, wantsGpu } from './hostenforce.ts';
import { commandMemEnd, commandMemStart } from './oom.ts';

/**
 * Host jobs: Helm claims for heavy commands itself, so agents never call claim_host for one job.
 *
 * - A builder's Bash call that needs a claim (known heavy, or naming HELM_RESOURCE=...) and holds none for it passes
 *   jobGate: Helm claims the host (the one HELM_HOST names or the command ssh-es to, else this machine) for it. Granted:
 *   the command runs, bound to that claim (an auto claim). Queued: the call is refused with "parked", the command is
 *   kept in parked_commands, and when the queue grants the lease (hosts.ts grantNext) Helm runs it itself with no turn
 *   of the agent's.
 * - A long command that ssh-es to a known host (in the background, known heavy, or with an estimate) is not run by the
 *   agent's shell: Helm runs it itself, supervised (hostsupervise.ts), and the call is answered with that.
 * - Every command Helm runs is supervised: detached on its host (the ssh's remote part there; anything else here), with
 *   a silence watch and a ceiling. It ends with a note to the agent (exit code, last lines, the output file; or why Helm
 *   stopped it, with what it found). That note wakes it. A stopped job ends its lease and shows on its banner until the
 *   agent acts.
 * - When a command under an auto claim ends, the claim runs the agent's next parked command or ends (hosts.ts).
 * - No hold-and-wait: an agent holding a lease whose command needs another that is taken is refused (claimHost).
 */

/** Notes to agents about the commands Helm ran for them (runtime.ts sends them; tests record them). */
let jobNote: (agentId: string, text: string) => void = () => {};
export const onJobNote = (fn: (agentId: string, text: string) => void) => {
  jobNote = fn;
};

/** A note to an agent about a job Helm ran for it (baselines.ts tells every asker of a baseline run). */
export const noteAgent = (agentId: string, text: string) => jobNote(agentId, text);

/**
 * Jobs Helm runs for itself (baselines.ts, projecttoolsjob.ts): each hook sees every job's end first and returns true when
 * the job was its own, so the generic note is not sent. The gate hook sees every builder Bash call after bashCheck (a duplicate of a
 * stored baseline is refused).
 */
const ownJobHooks: ((id: string, end: JobEnd) => boolean)[] = [];
const ownJobEnded = (id: string, end: JobEnd) => ownJobHooks.some((fn) => fn(id, end));
export const onOwnJobEnded = (fn: (id: string, end: JobEnd) => boolean) => {
  ownJobHooks.push(fn);
};
/**
 * Helm's own jobs (a tool run, a baseline) are filed under an agent's id but are not its turn: when that agent stops,
 * errors or closes they keep running, with their claims (hosts.ts releaseAgentClaims). Each owner registers a check.
 */
const ownChecks: ((id: string) => boolean)[] = [];
export const onOwnJobCheck = (fn: (id: string) => boolean) => {
  ownChecks.push(fn);
};
export const isOwnJob = (id: string) => ownChecks.some((fn) => fn(id));

/** A job Helm lost at a restart (recoverJobs): a hook returns true when it was its own, and no agent is told. */
const lostHooks: ((id: string, how: 'restart' | 'stopped') => boolean)[] = [];
/** A job of Helm's own ended with no end of its own: lost at a restart (recoverJobs), or the user stopped the project. */
export const onOwnJobLost = (fn: (id: string, how: 'restart' | 'stopped') => boolean) => {
  lostHooks.push(fn);
};
let extraGate: (agent: Row, command: string, cwd?: string) => string | null = () => null;
export const onJobGate = (fn: typeof extraGate) => {
  extraGate = fn;
};

/** How Helm runs a command (tests may replace it): supervised; its end comes back through jobEnded. */
export let launch = (job: StartJob): void => void startSupervised(job);
export const setLaunch = (fn: typeof launch) => {
  launch = fn;
};

const mins = (ms: number) => (ms >= 90_000 ? `${Math.round(ms / 60_000)} min` : `${Math.max(1, Math.round(ms / 1000))} s`);
const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;

/** The project host a command runs on: the one HELM_HOST names or its ssh target, else this machine. */
function jobHost(projectId: string, ref: string | null, named: boolean): Row | { error: string } | null {
  const host = knownHost(projectId, ref);
  if (host) return host;
  if (named) return { error: `HELM_HOST=${ref} is not one of this project's hosts (list_hosts).` };
  // An ssh to a machine Helm does not know, or nothing named: this machine.
  return projectHosts(projectId).find((h) => h.is_local) ?? null;
}
function knownHost(projectId: string, ref: string | null): Row | undefined {
  const r = String(ref ?? '').toLowerCase();
  if (!r) return undefined;
  return projectHosts(projectId).find((h) => h.id === ref || String(h.name).toLowerCase() === r || (h.ssh_target && (String(h.ssh_target).toLowerCase() === r || String(h.ssh_target).toLowerCase().endsWith(`@${r}`))));
}

// ---------- ssh commands ----------

/** ssh options that take an argument. */
const SSH_ARG = new Set('BbcDEeFIiJLlmOoPpQRSWw'.split(''));

/**
 * A command of the shape `[VAR=x ...] [cd dir &&] ssh [options] target remote words [2>&1] [| local filter]`: the
 * target, the remote command as ssh sends it (its words joined by spaces), and the local filter. null for anything
 * else, or when the local shell would change the remote words (an unquoted or double-quoted $ or backquote, a glob, a
 * redirection, a leading ~): those keep running as the agent wrote them.
 */
export function parseSsh(command: string): { target: string; remote: string; filter: string | null } | null {
  const c = String(command ?? '').trim();
  type Tok = { w: string; op?: string; end: number; raw: string };
  const toks: Tok[] = [];
  let i = 0;
  while (i < c.length) {
    if (/\s/.test(c[i])) {
      i++;
      continue;
    }
    const op = /^(\|\||&&|\||;|&)/.exec(c.slice(i));
    if (op) {
      toks.push({ w: '', op: op[1], end: i + op[1].length, raw: op[1] });
      i += op[1].length;
      continue;
    }
    if (c.startsWith('2>&1', i) && (i + 4 >= c.length || /[\s|]/.test(c[i + 4]))) {
      i += 4;
      continue;
    }
    const start = i;
    let w = '';
    while (i < c.length && !/[\s|;&]/.test(c[i])) {
      const ch = c[i];
      if (ch === "'") {
        const e = c.indexOf("'", i + 1);
        if (e < 0) return null;
        w += c.slice(i + 1, e);
        i = e + 1;
      } else if (ch === '"') {
        let j = i + 1;
        while (j < c.length && c[j] !== '"') {
          if (c[j] === '$' || c[j] === '`') return null;
          if (c[j] === '\\' && j + 1 < c.length && '"\\$`'.includes(c[j + 1])) {
            w += c[j + 1];
            j += 2;
          } else w += c[j++];
        }
        if (j >= c.length) return null;
        i = j + 1;
      } else if (ch === '\\' && i + 1 < c.length) {
        w += c[i + 1];
        i += 2;
      } else if ('$`<>*?(){}'.includes(ch) || (ch === '~' && i === start)) return null;
      else w += c[i++];
    }
    toks.push({ w, end: i, raw: c.slice(start, i) });
  }
  let k = 0;
  while (k < toks.length && !toks[k].op && /^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[k].raw)) k++;
  if (toks[k]?.w === 'cd' && toks[k + 1] && !toks[k + 1].op && toks[k + 2]?.op === '&&') k += 3;
  if (toks[k]?.w !== 'ssh' || toks[k].op) return null;
  k++;
  while (k < toks.length && !toks[k].op && toks[k].w.startsWith('-')) {
    const opt = toks[k].w;
    k += opt.length === 2 && SSH_ARG.has(opt[1]) ? 2 : 1;
  }
  const target = toks[k];
  if (!target || target.op || !target.w) return null;
  k++;
  const words: string[] = [];
  while (k < toks.length && !toks[k].op) words.push(toks[k++].w);
  if (!words.length) return null;
  let filter: string | null = null;
  if (k < toks.length) {
    if (toks[k].op !== '|') return null;
    filter = c.slice(toks[k].end).trim();
    if (!filter) return null;
  }
  return { target: target.w, remote: words.join(' '), filter };
}

/** A long command that ssh-es to a known host other than this machine: Helm runs it, supervised. */
function routedSsh(projectId: string, input: Row): Row | null {
  const command = String(input.command ?? '');
  const ssh = parseSsh(command);
  if (!ssh) return null;
  const host = knownHost(projectId, ssh.target);
  if (!host || host.is_local) return null;
  const long = input.run_in_background === true || needsClaim(projectId, command) || jobSpec(command).estimateMs != null;
  return long ? host : null;
}

// ---------- running a job ----------

export type Job = { id: string; project_id: string; agent_id: string; task_id: string | null; command: string; label: string; cwd: string; host_id: string; claim_id: string | null; estimate_ms: number | null; env?: NodeJS.ProcessEnv };

/**
 * The environment an agent's own shell has (runtime.ts gives it to the agent's process, so its Bash calls inherit it):
 * a command Helm runs for the agent later gets the same.
 * OWNER_HELM_AGENT names the outermost agent and survives what clears HELM_ variables (testenv.ts, scratch Helms): the
 * reaper (reaper.ts) knows whose a leftover process is by it.
 */
export function agentShellEnv(project: Row | undefined, agentId: string): NodeJS.ProcessEnv {
  return { ...process.env, ...(project ? sharedBuildEnv(project) : {}), ...compileCacheEnv(project), HELM_AGENT_ID: agentId, OWNER_HELM_AGENT: process.env.OWNER_HELM_AGENT || agentId };
}

/** Run a command for an agent, supervised: its row (a running command of Helm's), then the start on its host. */
export function runJob(p: Job): Row {
  const host = get('SELECT * FROM hosts WHERE id = ?', p.host_id);
  const outFile = join(DATA_DIR, 'jobs', `${p.id}.output`);
  try {
    mkdirSync(join(DATA_DIR, 'jobs'), { recursive: true });
  } catch {}
  run(
    'INSERT INTO running_commands (id, project_id, agent_id, session_agent_id, task_id, command, label, host_id, host_name, claim_id, background, started_at, estimate_ms, output_file, helm_run) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,1)',
    p.id, p.project_id, p.agent_id, p.agent_id, p.task_id, p.command, p.label, p.host_id, host?.name ?? null, p.claim_id, 1, now(), p.estimate_ms, outFile,
  );
  touchProject(p.project_id);
  const project = getProject(p.project_id);
  const spec = jobSpec(p.command);
  const ssh = parseSsh(p.command);
  const target = ssh ? knownHost(p.project_id, ssh.target) : undefined;
  // The ssh's remote part runs detached on its host; anything else here, in the agent's folder.
  const remote = ssh && target && !target.is_local ? target : null;
  // Run here: its memory is this machine's, so a kill for memory can be told (oom.ts).
  if (!remote) commandMemStart(p.id);
  launch({
    id: p.id, projectId: p.project_id, agentId: p.agent_id,
    host: remote ?? localHost(),
    command: remote ? ssh!.remote : p.command,
    cwd: remote ? '' : p.cwd,
    filter: remote ? ssh!.filter : null,
    outFile,
    env: remote ? undefined : p.env ?? { ...checkEnv(), ...(project ? sharedBuildEnv(project) : {}), ...compileCacheEnv(project) },
    estimateMs: p.estimate_ms, maxMs: spec.maxMs, retry: spec.retry,
    // A command run here that reaches another machine itself: its work there is not seen, so only the ceiling applies.
    watchSilence: !!remote || !/(?:^|[\s;&|('"])ssh\s/.test(p.command),
  });
  return { host: remote ?? host, silence: silenceFor(p.estimate_ms), ceiling: ceilingFor(p.estimate_ms, spec.maxMs) };
}

/** Helm takes a builder's long ssh command: run supervised now, and the call answered with that. */
function supervise(agent: Row, host: Row, input: Row, cwd: string | undefined, claimId: string | null, toolUseId?: string): string {
  const command = String(input.command ?? '');
  const label = String(input.description ?? '').trim() || command.replace(/\s+/g, ' ').slice(0, 80);
  const r = runJob({
    id: newId('job'), project_id: agent.project_id, agent_id: agent.id, task_id: agent.task_id ?? null, command, label: label.slice(0, 200),
    cwd: cwd || getProject(agent.project_id)?.path || DATA_DIR, host_id: host.id, claim_id: claimId, estimate_ms: estimateMs(agent.project_id, command),
  });
  commandRefused(toolUseId);
  return (
    `Helm runs this for you on ${host.name}, supervised: detached there, stopped only after ${mins(r.silence)} with no sign of life or at ${mins(r.ceiling)}. ` +
    `Do not run it again or wait for it: carry on, and Helm sends you its exit code and output when it ends.`
  );
}

/**
 * A builder's Bash call, after the checks every call gets: null to let it run (claimed for when it needs a claim), or
 * why not (refused, parked until the claim is granted, or run by Helm, supervised). `cwd`: the session's folder.
 */
export function jobGate(agent: Row, input: Row, toolUseId?: string, cwd?: string): string | null {
  const why = bashCheck(agent, input);
  if (why) return why;
  const command = String(input.command ?? '');
  // The project's own command rules (rulestore.ts), then a duplicate of a stored baseline (baselines.ts).
  const dup = commandRuleGate(agent.project_id, command) ?? extraGate(agent, command, cwd);
  if (dup) {
    commandRefused(toolUseId);
    return dup;
  }
  const routed = routedSsh(agent.project_id, input);
  const go = (claimId: string | null) => (routed ? supervise(agent, routed, input, cwd, claimId, toolUseId) : null);
  const spec = jobSpec(command);
  const named = /HELM_HOST=/.test(command);
  // A known GPU launch here (wantsGpu): the GPU lease. Marked HELM_RESOURCE=none: no GPU lease, the mark logged (a
  // process of it on the GPU is still caught, hostenforce.ts). Wholly matched by the project's light patterns: no claim.
  let gpu = false;
  if (spec.none) noteNoGpuMark(agent, command);
  else if (!spec.resource) {
    const h = jobHost(agent.project_id, spec.host, named);
    gpu = !!h && !('error' in h) && wantsGpu(command, h.id, agent.project_id);
  }
  if (!gpu && !spec.resource) {
    const light = lightRule(command, agent.project_id);
    if (light) {
      if (needsClaim(agent.project_id, command)) queueRuleApplied(agent.project_id, light);
      return go(null);
    }
  }
  if (!gpu && !needsClaim(agent.project_id, command)) return go(null);
  const resource = spec.resource ?? (gpu ? 'gpu' : HEAVY);
  const held = leasesHeld(agent.id);
  // Nothing named: a lease the agent holds covers it, as when it claimed with claim_host.
  if (held.length && !spec.resource && !gpu && !named) return go(held[0].id);
  const host = jobHost(agent.project_id, spec.host, named);
  if (!host) return go(null);
  if ('error' in host) return host.error;
  const mine = held.find((c) => c.host_id === host.id && c.resource === resource);
  if (mine) return go(mine.id);
  const label = String(input.description ?? '').trim() || command.replace(/\s+/g, ' ').slice(0, 80);
  const res = claimHost(agent.id, host.id, label, resource === HEAVY, { resource, auto: true });
  if ('error' in res) {
    commandRefused(toolUseId);
    return res.error;
  }
  if (!res.queued) {
    // Granted. The call's row may already exist (its tool_use came first): bind it to the claim now.
    const claim = get('SELECT c.id, h.name FROM host_claims c JOIN hosts h ON h.id = c.host_id WHERE c.agent_id = ? AND c.host_id = ? AND c.resource = ?', agent.id, host.id, resource);
    if (routed) return go(claim?.id ?? null);
    if (claim && toolUseId) run('UPDATE running_commands SET claim_id = ?, host_id = ?, host_name = ? WHERE id = ? AND ended_at IS NULL', claim.id, host.id, claim.name, toolUseId);
    return null;
  }
  const place = queuePlace(agent.id);
  const view = agent.task_id ? taskQueue(agent.task_id).find((q) => q.agent_id === agent.id) : null;
  const wait = view?.wait_ms != null ? `, about ${mins(view.wait_ms)} to wait` : '';
  const behind = view?.behind ? ` behind "${view.behind.agent_name}" of ${view.behind.project_name}` : '';
  commandRefused(toolUseId);
  // Waiting for a GPU: where another one is free now, and how to say a command needs none.
  const elsewhere =
    resource === HEAVY ? '' : freeElsewhere(agent.project_id, host.id, resource) + (gpu ? ' If this command never uses the GPU, run it again with HELM_RESOURCE=none before it: Helm logs the mark, and a GPU process from it is still caught.' : '');
  // Run later only what runs the same then: in the agent's folder, and changing no files (an edit made later could
  // land on files that moved on since). Anything else waits in line unrun, and the agent runs it on its turn.
  if (!cwd || editsFiles(command)) {
    touchProject(agent.project_id);
    return (
      `Queued: retry when granted. ${resourceLabel(host.name, resource)} is taken (${ordinal(place?.place ?? 1)} in line${behind}${wait}), and Helm did not park this command: ` +
      (cwd ? 'it changes files, and run later it could land on newer ones. ' : 'Helm does not know the folder it runs in. ') +
      `You keep your place: Helm tells you when your turn comes, then run it again. Split edits from the long part to have that parked. release_host ${host.name} leaves the line.${elsewhere}`
    );
  }
  // The command as given, in full (a heredoc intact), with the agent's folder and its shell's environment.
  run(
    'INSERT INTO parked_commands (id, project_id, agent_id, task_id, command, label, cwd, host_id, resource, estimate_ms, parked_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    newId('job'), agent.project_id, agent.id, agent.task_id ?? null, command, label.slice(0, 200), cwd, host.id, resource, estimateMs(agent.project_id, command), now(),
  );
  touchProject(agent.project_id);
  return (
    `Parked, not refused: ${resourceLabel(host.name, resource)} is taken (${ordinal(place?.place ?? 1)} in line${behind}${wait}). ` +
    `Helm runs this command itself when your turn comes, in ${cwd} with your shell's environment, and sends you its exit code and output when it ends: do not run it again, and do not wait for it. Carry on with other work, or end your turn. release_host ${host.name} drops it.${elsewhere}`
  );
}

/** The lease is the agent's now: run its oldest parked command for that host and resource under it. */
function startParked(agentId: string, hostId: string, resource: string, claimId: string): boolean {
  const p = get("SELECT * FROM parked_commands WHERE agent_id = ? AND host_id = ? AND resource = ? AND state = 'parked' ORDER BY parked_at LIMIT 1", agentId, hostId, resource);
  const agent = getAgent(agentId);
  if (!p || !agent) return false;
  run("UPDATE parked_commands SET state = 'started' WHERE id = ?", p.id);
  runJob({ id: p.id, project_id: p.project_id, agent_id: agentId, task_id: p.task_id, command: p.command, label: p.label, cwd: p.cwd, host_id: hostId, claim_id: claimId, estimate_ms: p.estimate_ms, env: agentShellEnv(getProject(p.project_id), agentId) });
  return true;
}

const lastLines = (file: string) => {
  let out = '';
  try {
    out = readFileSync(file, 'utf8');
  } catch {}
  return out.split('\n').slice(-30).join('\n').slice(-2500).trim();
};

/** A supervised job ended (hostsupervise.ts; a test's stand-in calls it too). */
export function jobEnded(id: string, end: JobEnd) {
  if (end.reason === 'exit') finished(id, end);
  else stopped(id, end);
}

/** A command Helm ran ended: remembered like any other (its claim moves on), and the agent told, which wakes it. */
function finished(id: string, end: JobEnd) {
  const r = get('SELECT r.*, h.name AS host FROM running_commands r LEFT JOIN hosts h ON h.id = r.host_id WHERE r.id = ?', id);
  if (!r || r.ended_at != null) return;
  const ms = Math.max(0, now() - Number(r.started_at));
  run("UPDATE parked_commands SET state = 'done' WHERE id = ?", id);
  commandEnded(id, 'notification');
  const memLine = commandMemEnd(id, end.code === 137 ? 'exit code 137' : '');
  if (ownJobEnded(id, end)) return;
  const last = end.filtered != null ? end.filtered.trim().slice(-2500) : lastLines(String(r.output_file));
  const still = get('SELECT c.resource, h.name FROM host_claims c JOIN hosts h ON h.id = c.host_id WHERE c.id = ? AND c.auto = 0', r.claim_id ?? '');
  jobNote(
    r.agent_id,
    `<helm-note kind="job">The command Helm ran for you on ${r.host ?? 'its host'} ${end.code == null ? 'ended with no exit code (its processes were gone: killed, or the host restarted)' : `ended with exit code ${end.code}`} after ${mins(ms)}: ${r.label || r.command.slice(0, 120)}\n` +
      (end.retried ? `Helm stopped it once and ran it again (HELM_RETRY).\n` : '') +
      (last ? `${end.filtered != null ? 'Output through your filter' : 'Last lines'}:\n\`\`\`\n${last}\n\`\`\`\n` : 'It printed nothing.\n') +
      `Full output: ${r.output_file}` +
      (memLine ? `\n${memLine}` : '') +
      (still ? `\nYou still hold ${resourceLabel(still.name, still.resource)} (claim_host): release_host when you are done.` : '') +
      `</helm-note>`,
  );
}

/** The banner's line for a job Helm stopped. */
export function stoppedLine(end: Pick<JobEnd, 'reason' | 'minutes'>): string {
  if (end.reason === 'stall') return `stalled — stopped after ${end.minutes} min of silence`;
  if (end.reason === 'ceiling') return `stopped at its ${end.minutes} min ceiling`;
  if (end.reason === 'lost') return `host unreachable for ${end.minutes} min — no longer followed`;
  return 'could not start on its host';
}

/** Helm stopped a job (stall, ceiling), lost its host, or could not start it: the lease ends and the agent is told. */
function stopped(id: string, end: JobEnd) {
  const r = get('SELECT r.*, h.name AS host FROM running_commands r LEFT JOIN hosts h ON h.id = r.host_id WHERE r.id = ?', id);
  if (!r || r.ended_at != null) return;
  const line = stoppedLine(end);
  run('UPDATE running_commands SET ended_at = ?, stopped = ?, stop_seen = 0 WHERE id = ?', now(), line, id);
  run("UPDATE parked_commands SET state = 'done' WHERE id = ?", id);
  if (r.claim_id) endLease(r.claim_id);
  touchProject(r.project_id);
  if (ownJobEnded(id, end)) return;
  const what = r.label || r.command.slice(0, 120);
  const why =
    end.reason === 'stall' ? `stalled: no output, heartbeat, CPU or GPU use for ${end.minutes} min, so Helm stopped its whole process tree and ended its lease`
      : end.reason === 'ceiling' ? `reached its ceiling of ${end.minutes} min while still running, so Helm stopped its whole process tree and ended its lease (HELM_MAX_MIN sets a higher one)`
        : end.reason === 'lost' ? `could not be followed: ${r.host ?? 'its host'} did not answer for ${end.minutes} min. It may still be running there; its lease ended`
          : `could not start on ${r.host ?? 'its host'}; its lease ended`;
  const last = lastLines(String(r.output_file));
  jobNote(
    r.agent_id,
    `<helm-note kind="job">The command Helm ran for you on ${r.host ?? 'its host'} ${why}: ${what}\n` +
      (end.retried ? `It had already been stopped once and run again (HELM_RETRY).\n` : '') +
      (last ? `Last lines:\n\`\`\`\n${last}\n\`\`\`\n` : 'It printed nothing.\n') +
      (end.findings ? `What Helm found:\n\`\`\`\n${end.findings.slice(-3000)}\n\`\`\`\n` : '') +
      `Full output: ${r.output_file}. Find the cause before running it again; a job that is busy but quiet can print HELM-ALIVE lines or touch $HELM_HEARTBEAT.</helm-note>`,
  );
}

onSupervised({
  ended: jobEnded,
  warn: (id, text) => {
    const r = get('SELECT agent_id, label, command FROM running_commands WHERE id = ? AND ended_at IS NULL', id);
    if (r) jobNote(r.agent_id, `<helm-note kind="job">Your job "${r.label || String(r.command).slice(0, 120)}" nears its ceiling. ${text}</helm-note>`);
  },
});

/**
 * An agent stopped or was closed: its parked commands are dropped and the ones Helm runs for it stopped. Helm's own jobs
 * filed under it stay, unless `everything` (the user stopped the project).
 */
function stopJobs(agentId: string, everything = false) {
  for (const p of all("SELECT id FROM parked_commands WHERE agent_id = ? AND state = 'parked'", agentId)) if (everything || !isOwnJob(p.id)) run("UPDATE parked_commands SET state = 'dropped' WHERE id = ?", p.id);
  run('UPDATE running_commands SET stop_seen = 1 WHERE agent_id = ? AND stopped IS NOT NULL', agentId);
  for (const r of all('SELECT id, project_id FROM running_commands WHERE agent_id = ? AND helm_run = 1 AND ended_at IS NULL', agentId)) {
    if (!everything && isOwnJob(r.id)) continue;
    run('UPDATE running_commands SET ended_at = ? WHERE id = ?', now(), r.id);
    run("UPDATE parked_commands SET state = 'dropped' WHERE id = ?", r.id);
    cancelSupervised(r.id);
    touchProject(r.project_id);
    if (everything && isOwnJob(r.id)) lostHooks.some((fn) => fn(r.id, 'stopped'));
  }
}

/** Parked commands of an agent left the queue they waited in (released, or granted elsewhere): dropped and told. */
function dropParked(agentId: string, hostId: string, resource: string) {
  const rows = all("SELECT id, label FROM parked_commands WHERE agent_id = ? AND host_id = ? AND resource = ? AND state = 'parked'", agentId, hostId, resource);
  if (!rows.length) return;
  run("UPDATE parked_commands SET state = 'dropped' WHERE agent_id = ? AND host_id = ? AND resource = ? AND state = 'parked'", agentId, hostId, resource);
  jobNote(agentId, `<helm-note kind="job">Helm dropped ${rows.length === 1 ? 'the command it parked' : `${rows.length} commands it parked`} for you (${rows.map((r) => r.label).join('; ')}): you left that queue. Run it again if you still need it.</helm-note>`);
}

onParkedJobs({ start: startParked, stop: stopJobs, drop: dropParked, own: isOwnJob });

/**
 * At boot: jobs still supervised on their hosts are followed again (they never depended on Helm's process); any other
 * command Helm ran was cut off with it, and its agent is told to run it again. Outputs over a week old go.
 */
export function recoverJobs() {
  const dir = join(DATA_DIR, 'jobs');
  try {
    for (const f of readdirSync(dir)) if (Date.now() - statSync(join(dir, f)).mtimeMs > 7 * 86400_000) rmSync(join(dir, f), { force: true });
  } catch {}
  recoverSupervised();
  for (const r of all('SELECT id, agent_id, label, command FROM running_commands WHERE helm_run = 1 AND ended_at IS NULL')) {
    if (isSupervised(r.id)) continue;
    run('UPDATE running_commands SET ended_at = ? WHERE id = ?', now(), r.id);
    run("UPDATE parked_commands SET state = 'dropped' WHERE id = ?", r.id);
    if (lostHooks.some((fn) => fn(r.id, 'restart'))) continue;
    jobNote(r.agent_id, `<helm-note kind="job">Helm restarted while running a command for you, which stopped it: ${r.label || String(r.command).slice(0, 120)}. Run it again if you still need it.</helm-note>`);
  }
}

let poll: NodeJS.Timeout | null = null;
/** Runner: read running commands' output for HELM-PROGRESS lines every few seconds, and follow supervised jobs. */
export function startJobPolling() {
  poll ??= setInterval(() => {
    try {
      pollProgress();
    } catch (err) {
      console.error('Progress poll failed:', err);
    }
  }, 5000);
  poll.unref();
  startSupervising();
}
export function stopJobPolling() {
  if (poll) clearInterval(poll);
  poll = null;
  stopSupervising();
}
