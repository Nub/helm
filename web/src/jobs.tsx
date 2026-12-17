import type { ProjectState, QueuedJob, RunningCommand } from './api';
import { Icon, href, useTick } from './ui';

/**
 * Host jobs (server/hostjobs.ts, commands.ts): a long command on a host shows as a named job with its host, elapsed time
 * against its estimate (or its HELM-PROGRESS n/N and step) and a bar; an agent waiting for a host resource shows as
 * Queued with its place, the expected wait and whom it waits behind. On the task row and page, Home and Hosts.
 */

/** A command that is a job: on a host, expected to take over a minute, or reporting progress. */
export const isJob = (c: RunningCommand) => !!c.host_name || (c.expected_ms ?? 0) > 60_000 || c.progress_total != null;

/** "under a minute", "12 min", "1 h 5 min". */
function span(ms: number): string {
  const m = Math.round(ms / 60_000);
  if (m < 1) return 'under a minute';
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`;
}
const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
/** "on zgamer · GPU": the host and the resource held (the plain heavy slot is not named). */
const onHost = (host?: string | null, resource?: string | null) => (host ? `on ${host}${resource && resource !== 'heavy' ? ` · ${resource === 'gpu' ? 'GPU' : resource}` : ''}` : '');
const jobTitle = (c: RunningCommand) => c.label || c.command.replace(/^cd \S+\s*&&\s*/, '').replace(/HELM_[A-Z_]+=\S+\s*/g, '');

function Bar({ value, over }: { value: number; over?: boolean }) {
  const pct = Math.round(Math.max(0, Math.min(1, value)) * 100);
  return (
    <div className={`job-bar ${over ? 'over' : ''}`} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
      <span style={{ width: `${pct}%` }} />
    </div>
  );
}

/** A running job. `where`: also say whose (task, and project) it is, for Home and Hosts. */
export function JobRunning({ j, compact = false, where = '', link }: { j: RunningCommand; compact?: boolean; where?: string; link?: string }) {
  useTick(10_000);
  const elapsed = Math.max(0, Date.now() - j.started_at);
  const est = j.expected_ms ?? null;
  const total = j.progress_total ?? 0;
  const n = j.progress_n ?? 0;
  const frac = total ? n / total : est ? elapsed / est : null;
  const over = est && elapsed > est && !(total && n >= total) ? elapsed - est : 0;
  const time = est ? `${span(elapsed)} of ~${span(est)}` : span(elapsed);
  // Whose it is, unless that is the job's own name (a task named for its job).
  const whose = where && where !== jobTitle(j) ? where : '';
  const bits = [whose, onHost(j.host_name, j.resource), total ? `${n}/${total}${j.step ? ` ${j.step}` : ''}` : '', time].filter(Boolean);
  const Tag = link ? 'a' : 'div';
  // Helm stopped it (a stall or its ceiling): said so, with no bar, until the agent acts (server/hostsupervise.ts).
  if (j.stopped) {
    return (
      <Tag className={`job-banner stopped ${compact ? 'compact' : ''}`} href={link} title={j.command}>
        <div className="job-head">
          <Icon name="hosts" size={compact ? 15 : 17} />
          <span className="job-title one-line">{jobTitle(j)}</span>
        </div>
        <div className="job-meta muted small one-line">
          <span className="job-stopped">{j.stopped}</span>
          {[onHost(j.host_name, j.resource), compact ? '' : whose].filter(Boolean).map((b) => ` · ${b}`).join('')}
        </div>
      </Tag>
    );
  }
  return (
    <Tag className={`job-banner running ${compact ? 'compact' : ''}`} href={link} title={j.command}>
      <div className="job-head">
        <Icon name="hosts" size={compact ? 15 : 17} />
        <span className="job-title one-line">{jobTitle(j)}</span>
      </div>
      {(
        <div className="job-meta muted small one-line">
          {(compact ? bits.filter((b) => b !== whose) : bits).join(' · ')}
          {over ? <span className="job-over"> · {span(over)} over</span> : null}
        </div>
      )}
      {frac != null && <Bar value={frac} over={!!over} />}
    </Tag>
  );
}

/** An agent waiting in a host resource's queue: place, expected wait, and whom it waits behind. */
export function JobQueued({ q, compact = false, where = '', link }: { q: QueuedJob; compact?: boolean; where?: string; link?: string }) {
  const wait = q.wait_ms != null ? `~${span(q.wait_ms)}` : '';
  const behind = q.behind ? `behind ${q.behind.task_title ? `“${q.behind.task_title}”` : q.behind.agent_name}${q.behind.project_name ? ` (${q.behind.project_name})` : ''}` : '';
  const Tag = link ? 'a' : 'div';
  return (
    <Tag className={`job-banner queued ${compact ? 'compact' : ''}`} href={link}>
      <div className="job-head">
        <Icon name="clock" size={compact ? 15 : 17} />
        <span className="job-title one-line">Queued: {q.activity}</span>
      </div>
      <div className={`job-meta muted small ${compact ? 'one-line' : ''}`}>{(compact ? [onHost(q.host_name, q.resource), `${ordinal(q.place)} in line`, wait] : [where !== q.activity ? where : '', onHost(q.host_name, q.resource), `${ordinal(q.place)} in line`, wait, behind]).filter(Boolean).join(' · ')}</div>
    </Tag>
  );
}

/** A task's jobs: queued places first (what holds it up), then what runs. */
export function TaskJobs({ running = [], queued = [], compact = false }: { running?: RunningCommand[]; queued?: QueuedJob[]; compact?: boolean }) {
  const jobs = running.filter(isJob);
  if (!jobs.length && !queued.length) return null;
  return (
    <div className={`task-jobs ${compact ? 'compact' : ''}`}>
      {queued.map((q) => (
        <JobQueued key={q.id} q={q} compact={compact} />
      ))}
      {jobs.map((j) => (
        <JobRunning key={j.id} j={j} compact={compact} />
      ))}
    </div>
  );
}

/** Home: host jobs whose task has no card there (inside the cards otherwise), each opening its task. */
export function HomeJobs({ s, inCards }: { s: ProjectState; inCards: boolean }) {
  const carded = new Set(!inCards ? [] : s.tasks.filter((t) => t.state === 'active').map((t) => t.id));
  const own = (id?: string | null) => !!id && carded.has(id);
  const running = (s.jobs ?? []).filter(isJob).filter((j) => !own(j.task_id));
  const queued = (s.job_queue ?? []).filter((q) => !own(q.task_id));
  if (!running.length && !queued.length) return null;
  const to = (taskId?: string | null) => (taskId ? href('p', s.project.id, 'tasks', taskId) : undefined);
  return (
    <section className="home-jobs" aria-label="Host jobs">
      {running.map((j) => (
        <JobRunning key={j.id} j={j} where={j.task_title ?? j.agent_name ?? ''} link={to(j.task_id)} />
      ))}
      {queued.map((q) => (
        <JobQueued key={q.id} q={q} where={q.task_title ?? q.agent_name} link={to(q.task_id)} />
      ))}
    </section>
  );
}

/** One short line for a task's jobs, for the timeline's tiles: "on zgamer · 3/8 step · 12 min of ~20 min", or "Queued on zgamer · 2nd in line". */
export function jobLine(running: RunningCommand[], queued: QueuedJob[]): string {
  const q = queued[0];
  if (q) return ['Queued', onHost(q.host_name, q.resource), `${ordinal(q.place)} in line`].filter(Boolean).join(' · ').replace('Queued · on', 'Queued on');
  const j = running.filter(isJob)[0];
  if (!j) return '';
  if (j.stopped) return `${j.stopped}${j.host_name ? ` ${onHost(j.host_name, j.resource)}` : ''}`;
  const elapsed = Math.max(0, Date.now() - j.started_at);
  const total = j.progress_total ?? 0;
  const time = j.expected_ms ? `${span(elapsed)} of ~${span(j.expected_ms)}` : span(elapsed);
  return [onHost(j.host_name, j.resource), total ? `${j.progress_n ?? 0}/${total}${j.step ? ` ${j.step}` : ''}` : '', time].filter(Boolean).join(' · ');
}
