import { execFile } from 'node:child_process';
import { GH_PATH } from './config.ts';

/**
 * The GitHub line on a project's Home: which repository the project is (its checkout's `origin`, or the repository
 * set by hand in Setup), and what it looks like there: unpushed commits (local git), last push, open pull requests
 * and issues, and the default branch's latest Actions run. Read only: never pushes, never writes to GitHub.
 *
 * Fetched with `gh` (HELM_GH_PATH) and cached per project for 10 minutes; a stale entry is returned at once and
 * refreshed in the background. Any failure (no gh, no login, no access, no network) gives null, also cached, so
 * Home simply shows no line. No database import: the API passes the project's path and its hand-set repository.
 */

export type GitHubLine = {
  repo: string;
  url: string;
  /** Commits on HEAD that are on no remote branch; null when the checkout has no remote. */
  unpushed: number | null;
  pushedAt: number | null;
  prs: number;
  issues: number;
  /** The default branch's latest Actions run, or null when there is none. */
  ci: { state: 'success' | 'failure' | 'running' | 'other'; url: string } | null;
};

// GitHub owners are letters, digits and hyphens; repository names add dots and underscores.
const OWNER = /^[A-Za-z0-9-]+$/;
const NAME = /^[A-Za-z0-9_.-]+$/;

/** owner/name from a GitHub remote URL (ssh, scp-like, https, git) or a bare "owner/name"; null for anything else. */
export function parseGitHubRepo(input: string | null | undefined): string | null {
  const s = (input ?? '').trim();
  if (!s) return null;
  let path: string | null = null;
  const scp = /^(?:[\w.-]+@)?github\.com:(.+)$/i.exec(s);
  if (scp) path = scp[1];
  else if (/^[a-z+]+:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      if (u.hostname.toLowerCase() !== 'github.com' && u.hostname.toLowerCase() !== 'www.github.com') return null;
      path = u.pathname;
    } catch {
      return null;
    }
  } else if (/^[^/:@\s]+\/[^/:@\s]+$/.test(s)) path = s;
  if (path === null) return null;
  const parts = path.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '').split('/');
  if (parts.length !== 2 || !OWNER.test(parts[0]) || !NAME.test(parts[1]) || parts[1] === '.' || parts[1] === '..') return null;
  return `${parts[0]}/${parts[1]}`;
}

type Out = { ok: boolean; stdout: string };
export type Exec = (cmd: string, args: string[], cwd?: string) => Promise<Out>;

const exec: Exec = (cmd, args, cwd) =>
  new Promise((done) => {
    execFile(cmd, args, { cwd, timeout: 20_000, maxBuffer: 4 * 1024 * 1024, killSignal: 'SIGKILL', encoding: 'utf8' }, (error, stdout) => {
      done({ ok: !error, stdout: String(stdout ?? '') });
    });
  });

/** The repository for a project: the one set by hand in Setup, else its checkout's GitHub `origin`, else null. */
export async function repoFor(path: string, manual: string | null | undefined, run: Exec = exec): Promise<string | null> {
  const set = parseGitHubRepo(manual);
  if (set) return set;
  const origin = await run('git', ['remote', 'get-url', 'origin'], path);
  return origin.ok ? parseGitHubRepo(origin.stdout) : null;
}

const QUERY = 'query($o:String!,$n:String!){repository(owner:$o,name:$n){url pushedAt defaultBranchRef{name} pullRequests(states:OPEN){totalCount} issues(states:OPEN){totalCount}}}';

/** Everything on the line for one project, or null when there is no repository or anything fails. */
export async function fetchLine(path: string, manual: string | null | undefined, run: Exec = exec): Promise<GitHubLine | null> {
  const repo = await repoFor(path, manual, run);
  if (!repo) return null;
  const [owner, name] = repo.split('/');
  const [meta, remotes] = await Promise.all([
    run(GH_PATH, ['api', 'graphql', '-f', `query=${QUERY}`, '-f', `o=${owner}`, '-f', `n=${name}`]),
    run('git', ['remote'], path),
  ]);
  if (!meta.ok) return null;
  const r = JSON.parse(meta.stdout)?.data?.repository;
  if (!r || typeof r.url !== 'string') return null;
  const branch: string | undefined = r.defaultBranchRef?.name;
  const [runs, ahead] = await Promise.all([
    branch ? run(GH_PATH, ['api', `repos/${repo}/actions/runs?branch=${encodeURIComponent(branch)}&per_page=1`]) : Promise.resolve({ ok: false, stdout: '' }),
    remotes.ok && remotes.stdout.trim() ? run('git', ['rev-list', '--count', 'HEAD', '--not', '--remotes'], path) : Promise.resolve({ ok: false, stdout: '' }),
  ]);
  let ci: GitHubLine['ci'] = null;
  if (runs.ok) {
    const w = JSON.parse(runs.stdout)?.workflow_runs?.[0];
    if (w && typeof w.html_url === 'string') {
      const state = w.status !== 'completed' ? 'running' : w.conclusion === 'success' ? 'success' : ['failure', 'timed_out', 'startup_failure'].includes(w.conclusion) ? 'failure' : 'other';
      ci = { state, url: w.html_url };
    }
  }
  const n = Number(ahead.stdout.trim());
  const pushed = typeof r.pushedAt === 'string' ? Date.parse(r.pushedAt) : NaN;
  return {
    repo,
    url: r.url,
    unpushed: ahead.ok && Number.isInteger(n) ? n : null,
    pushedAt: Number.isFinite(pushed) ? pushed : null,
    prs: Number(r.pullRequests?.totalCount) || 0,
    issues: Number(r.issues?.totalCount) || 0,
    ci,
  };
}

export const TTL_MS = 10 * 60_000;

/**
 * A per-key cache with background refresh: the first ask waits for the fetch; later asks get the last value at once,
 * and one older than the TTL starts a refresh for the next ask. A throwing fetch counts as null.
 */
export function lineCache<T>(fetch: (key: string) => Promise<T | null>, ttlMs = TTL_MS, now = () => Date.now()) {
  const entries = new Map<string, { at: number; value: T | null; pending?: Promise<T | null> }>();
  const refresh = (key: string): Promise<T | null> => {
    const e = entries.get(key);
    if (e?.pending) return e.pending;
    const pending = fetch(key)
      .catch(() => null)
      .then((value) => {
        // Forgotten meanwhile (the repository was changed in Setup): this answer is for the old one.
        if (entries.get(key)?.pending === pending) entries.set(key, { at: now(), value });
        return value;
      });
    entries.set(key, { at: e?.at ?? 0, value: e?.value ?? null, pending });
    return pending;
  };
  return {
    async get(key: string): Promise<T | null> {
      const e = entries.get(key);
      if (!e || (!e.at && e.pending)) return refresh(key);
      if (now() - e.at >= ttlMs) void refresh(key);
      return e.value;
    },
    forget(key: string) {
      entries.delete(key);
    },
  };
}
