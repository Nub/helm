import { execFile } from 'node:child_process';
import { autoPin } from './pins.ts';
import { planWindows, tokensByTier, tokensByWho } from './usage.ts';
import { removeWorkspace, workspacesView } from './hostwork.ts';
import { activityView } from './activitystats.ts';
import { pendingReminders, setReminder } from './reminders.ts';
import { findingStats } from './findingstats.ts';
import { recordReset } from './telemetryreset.ts';
import { BUILTINS, USER_NAME, approveWatch, listWatches, setWatch, watchView } from './watches.ts';
import type { WatchInput } from './watches.ts';
import { summariesView } from './contextsave.ts';
import { reduceState } from './historyreduce.ts';
import { getTiers, setTier } from './tiers.ts';
import { declaredChecks } from './projectchecks.ts';
import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { bus } from './bus.ts';
import { config } from './config.ts';
import { decideLan, decideProxySignIn, defaultAllowedHosts } from './lan.ts';
import type { LanSettings } from './lan.ts';
import { all, get, newId, now, run, tx } from './db.ts';
import { openRequestRows } from './reqstate.ts';
import type { Row } from './db.ts';
import { MAX_RECIPES, MAX_RUNS, baselinesView, removeRecipe, saveRecipe } from './baselinestore.ts';
import type { RecipeInput } from './baselinestore.ts';
import { gpuMarks, MAX_RULES, removeRule, rules, saveRule } from './rulestore.ts';
import type { RuleInput } from './rulestore.ts';
import { findProjectHost, allHostViews, attachHost, checkHost, createHost, deleteHost, detachHost, getHost, hostFields, hostsChanged, projectHostViews, projectQueue, sampleForPage, updateHost } from './hosts.ts';
import { runningJobs } from './commands.ts';
import { periodsOf, telemetryCsv, telemetrySummary } from './telemetry.ts';
import { focusCached } from './focus.ts';
import { reworkView } from './rework.ts';
import type { Filter as TelemetryFilter } from './telemetry.ts';
import { cancelResume } from './agenterrors.ts';
import { closeAgent, interruptAgent, liveCount, rootAgent, sendToAgent, tellDirector } from './agents.ts';
import { answerInbox } from './answers.ts';
import { askRunner, processRole, runnerStatus } from './runner.ts';
import { VERSION, endWait, restartAgents, startAdopt, startLiveUpdate, versionInfo } from './liveupdate.ts';
import { addJournal, addPreview, agentView, deletePreviewFiles, deletePreviewVersionFiles, getAgent, getProject, inboxView, listEvents, projectState, projectStructure, projectSummaries, previewVersions, resolvePreviewId, touchProject } from './store.ts';
import { crossLines } from './crossproject.ts';
import { DEFAULT_COLD_DAYS, discussionView, filedLinks, listDiscussions, requestHolders } from './discussions.ts';
import { createRequest, needingResponse } from './requests.ts';
import { HANDOFF_MESSAGE, handoffInfo, handoffState, markHandoffSeen } from './handoff.ts';
import { registerReportApi } from './reportapi.ts';
import { fetchLine, lineCache, parseGitHubRepo } from './github.ts';
import { registerAttachmentApi } from './attachmentapi.ts';
import { registerSiteSubmit } from './sitesubmit.ts';
import { registerAnnotationApi } from './annotations.ts';
import { registerIdeasApi } from './ideasapi.ts';
import { registerMapApi } from './mapapi.ts';
import { registerAccountsApi } from './accountsapi.ts';
import { registerCodexApi } from './codexapi.ts';
import { gptAvailable } from './codex.ts';
import { deleteProjectAttachments, pendingAttachments } from './attachments.ts';
import { reportSummary } from './reports.ts';
import { afterDocDeleted, docView, specState } from './spec.ts';
import { CREATE_QUESTION, hasCode, specWorkState } from './specwork.ts';
import { registerSpecApi } from './specapi.ts';
import { registerSearchApi } from './searchapi.ts';
import { registerKnowledgeApi } from './knowledgeapi.ts';
import { registerGlossaryApi } from './glossaryapi.ts';
import { registerProjectToolsApi } from './projecttoolsapi.ts';
import { registerDashboardApi } from './dashboardapi.ts';
import { registerReleaseApi } from './releaseapi.ts';
import { registerDownloadRoutes } from './dllinks.ts';
import { dashboardSummary } from './dashboards.ts';
import { releaseSummary } from './releases.ts';
import { registerTaskApi } from './taskapi.ts';
import { FIRST_PAGE, cursorOf, firstLists, parseCursor, registerPageApi } from './pages.ts';
import { registerCompression } from './compress.ts';
import { registerEtags } from './etag.ts';
import { registerRecurringApi } from './recurringapi.ts';
import { DEFAULT_MODE, changeMode, isStopped, modeCounts, modeView, resume as resumeProject, stopAll, windDown } from './projectmode.ts';
import { registerToolboxApi } from './toolboxapi.ts';
import { listDialogue } from './turns.ts';
import { STATE_LABEL, USER, createTask, listTasks, setTaskState, taskRef, taskView } from './tasks.ts';
import { EFFORTS, MODELS, defaultStructure } from './structure.ts';
import { teamDetails } from './teamview.ts';
import { attention } from './taskwatch.ts';
import { digest } from './digest.ts';
import { overview } from './overview.ts';
import { cleanupPlan, runCleanup } from './diskclean.ts';
import { isOwnHelm } from './ownhelm.ts';
import { DEFAULT_IDLE_MINUTES, activityProject, extendSession, getPeriod, listPeriods, presenceView, recordOwnerActivity, stepAway } from './sessions.ts';
import { openConsultViews } from './consults.ts';
import { ANSWERERS, DEFAULT_TRIAGE_MINUTES, decisionsFor, revokeRule, rulesFor } from './triage.ts';
import { resolveRefs } from './refs.ts';
import { contextBlock } from './chatcontext.ts';
import { diskStatus, healthDisk, saveDiskSettings, tick } from './disk.ts';
import { diskUsage } from './diskusage.ts';
import { zoneState } from './clock.ts';

const exec = promisify(execFile);

const COOKIE = 'helm_session';
const AUTONOMY = ['supervised', 'edits', 'auto', 'full'];
const sessionValue = createHash('sha256').update(`helm:${config.token}`).digest('hex');

/**
 * With a sign-in gate in front (HELM_TRUST_PROXY_SIGNIN), the passphrase is off: the only ways in are the gate and the
 * local network (lan.ts). The passphrase stays in config.json, unused, so turning the gate off brings it back.
 */
const passphraseOn = () => !config.trustProxySignIn;
/** The gate's name for the UI, or null without a gate ("1" means unnamed). */
const gateName = () => (!config.trustProxySignIn ? null : config.trustProxySignIn === '1' ? 'the sign-in gate' : config.trustProxySignIn);

function authed(req: FastifyRequest): boolean {
  if (!passphraseOn()) return false;
  const raw = req.headers.cookie ?? '';
  const m = raw.split(';').map((c) => c.trim()).find((c) => c.startsWith(`${COOKIE}=`));
  if (!m) return false;
  const given = Buffer.from(m.slice(COOKIE.length + 1));
  const want = Buffer.from(sessionValue);
  return given.length === want.length && timingSafeEqual(given, want);
}

let hostCache = { at: 0, hosts: new Set<string>() };
/** This machine's addresses can change (DHCP), so the allowed Host set is rebuilt at most every 30 seconds. */
function lanSettings(): LanSettings {
  if (Date.now() - hostCache.at > 30_000) {
    hostCache = { at: Date.now(), hosts: new Set([...defaultAllowedHosts(config.port), ...config.lanAllowedHosts]) };
  }
  return { enabled: config.lanNoLogin, allowedHosts: hostCache.hosts };
}

/** Signed in without the passphrase: at the proxy's sign-in gate ("sso") or by being on the local network ("lan"). */
function viaWithoutCookie(req: FastifyRequest): 'sso' | 'lan' | null {
  const r = { peer: req.raw.socket.remoteAddress, method: req.method, headers: req.headers };
  if (config.trustProxySignIn && decideProxySignIn(r, true).ok) return 'sso';
  if (config.lanNoLogin && decideLan(r, lanSettings()).ok) return 'lan';
  return null;
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'project';

function bad(reply: FastifyReply, message: string, code = 400) {
  return reply.code(code).send({ error: message });
}

/** Spec entries can be begun and stopped ('goal' and 'design' are the older names of an entry). */
const STEERABLE = ['entry', 'goal', 'design'];

export function registerApi(app: FastifyInstance) {
  app.addHook('onRequest', async (req, reply) => {
    const url = req.url;
    const open = url.startsWith('/api/login') || url.startsWith('/api/session') || url === '/api/health';
    // /dl/<token> (dllinks.ts) is deliberately not guarded: a release download link the user made and shared works
    // without signing in. It serves only release files a live token names, and answers 404 to anything else.
    // /sites/ (sitesweb.ts) is guarded; the keyed /site-files/ it redirects to is not: the key is the credential.
    // /hostdata/ (hostdataweb.ts) is not guarded either: hosts call it with a per-job key that only SSH delivers.
    const guarded = (url.startsWith('/api/') && !open) || url.startsWith('/artifacts/') || url.startsWith('/sites/');
    if (guarded && !authed(req) && !viaWithoutCookie(req)) return bad(reply, 'Not signed in', 401);
  });
  // ETags first: the tag is of the JSON, and a 304 has nothing left to compress.
  registerEtags(app);
  registerCompression(app);
  // Anything the owner does in a project (not viewing it) is activity that opens or extends a session (sessions.ts).
  // Before the handler, so a message it delivers to the director already carries the new presence.
  app.addHook('preHandler', async (req) => {
    const projectId = activityProject(req.method, req.routeOptions?.url, (req.params ?? {}) as Record<string, string>);
    if (projectId) {
      recordOwnerActivity(projectId);
      (req as any).helmActivity = projectId;
    }
  });
  // What the action recorded (a message, a state change) lands while it is handled, a moment after it started: the
  // session runs at least until the response, so those records fall inside it.
  app.addHook('onResponse', async (req) => {
    const projectId = (req as any).helmActivity as string | undefined;
    if (projectId) extendSession(projectId);
  });

  // ---------- session ----------

  // via says why: "sso" (the proxy's sign-in gate; signedInBy names it), "lan" (local network), "cookie" (the
  // passphrase), or null. The first two are reported even if the device also has a cookie, so the owner can see
  // which mode it is in.
  app.get('/api/session', async (req) => {
    const via = viaWithoutCookie(req) ?? (authed(req) ? 'cookie' : null);
    const signedInBy = via === 'sso' && config.trustProxySignIn !== '1' ? config.trustProxySignIn : null;
    // gate: set when there is no passphrase (a sign-in gate is in front), so the login page points there instead.
    // Signed in: the time zone state too, so the page reports its zone only when it differs (server/clock.ts).
    return { authed: via !== null, via, signedInBy, gate: gateName(),...(via !== null ? { timeZone: zoneState() } : {}) };
  });

  app.post('/api/login', async (req, reply) => {
    if (!passphraseOn()) return bad(reply, `No passphrase here: sign in through ${gateName()}`, 404);
    const { token } = (req.body ?? {}) as { token?: string };
    const a = Buffer.from(String(token ?? ''));
    const b = Buffer.from(config.token);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      await new Promise((r) => setTimeout(r, 600));
      return bad(reply, 'Wrong passphrase', 401);
    }
    // Secure only when the request came through an HTTPS proxy, so plain http on localhost and the LAN keeps working.
    // Forging the header could only make the cookie stop working for the forger.
    const secure = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim() === 'https' ? '; Secure' : '';
    reply.header('set-cookie', `${COOKIE}=${sessionValue}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000${secure}`);
    return { ok: true };
  });

  // ---------- version and live update (server/liveupdate.ts) ----------

  // Unauthenticated, for the update script's health check: it waits until the new build reports its own revision.
  // disk: { level: 'ok' | 'warning' | 'critical', full } (server/disk.ts); added later, so readers must not need it.
  // `runner`: the process that runs agents (server/runner.ts); in one process, this one. The update script checks its
  // revision after an update that restarts it, and waits for `working` to reach 0 before a deferred restart.
  app.get('/api/health', async () => {
    const r = runnerStatus();
    // working: agents mid-turn, and messages queued for agents the runner has not taken yet (they start turns).
    return { ok: true, rev: VERSION.rev, disk: healthDisk(), runner: { mode: r.mode, up: r.up, rev: r.rev, hash: r.hash, working: r.working + r.pending } };
  });

  /** The runner's state for the dashboard: up or restarting, its build, agents mid-turn, commands waiting for it. */
  app.get('/api/runner', async () => runnerStatus());
  /** The plan's usage windows as the runner last saw them (usage.ts): Home and the Helm page show one line each. */
  app.get('/api/plan', async () => ({ windows: planWindows(), by_tier: tokensByTier(), by_who: tokensByWho(), summaries: summariesView(null, 8), finding: findingStats() }));
  /** A project's declared checks and its latest full runs (projectchecks.ts), for the Helm page. */
  app.get('/api/projects/:id/checks', async (req) => {
    const id = (req.params as any).id;
    return { declared: declaredChecks(id), runs: all('SELECT id, commit_sha AS commit, status, failed_check, since_tasks, started_at, finished_at FROM check_runs WHERE project_id = ? ORDER BY id DESC LIMIT 10', id) };
  });
  // Baselines (baselinestore.ts): Setup's list of recipes with their latest stored results, and the user's edit and remove.
  app.get('/api/projects/:id/baselines', async (req) => {
    const id = (req.params as any).id;
    return { baselines: baselinesView(id), max: MAX_RECIPES, max_runs: MAX_RUNS, hosts: projectHostViews(id).map((h: any) => h.name) };
  });
  app.put('/api/projects/:id/baselines', async (req, reply) => {
    const id = (req.params as any).id;
    const b = (req.body ?? {}) as RecipeInput;
    const res = saveRecipe(id, b, USER_NAME, (h) => !!findProjectHost(id, h));
    if ('error' in res) return bad(reply, res.error);
    return { baselines: baselinesView(id) };
  });
  app.delete('/api/projects/:id/baselines/:name', async (req, reply) => {
    const { id, name } = req.params as any;
    if (!removeRecipe(id, String(name))) return bad(reply, 'No such baseline.');
    return { baselines: baselinesView(id) };
  });
  // Project rules (rulestore.ts): Setup's list with each rule's refusal count, and the user's edit and remove.
  app.get('/api/projects/:id/rules', async (req) => ({ rules: rules((req.params as any).id), max: MAX_RULES, marks: gpuMarks((req.params as any).id) }));
  app.put('/api/projects/:id/rules', async (req, reply) => {
    const id = (req.params as any).id;
    const res = saveRule(id, (req.body ?? {}) as RuleInput, USER_NAME);
    if ('error' in res) return bad(reply, res.error);
    return { rules: rules(id), max: MAX_RULES, marks: gpuMarks(id) };
  });
  app.delete('/api/projects/:id/rules/:name', async (req, reply) => {
    const { id, name } = req.params as any;
    if (!removeRule(id, String(name))) return bad(reply, 'No such rule.');
    return { rules: rules(id), max: MAX_RULES, marks: gpuMarks(id) };
  });
  /** Work tiers (tiers.ts): one table for the install, set by the user only. by_tier: tokens each tier used. */
  app.get('/api/tiers', async () => ({ tiers: getTiers(), models: MODELS, efforts: EFFORTS, by_tier: tokensByTier(), gpt: gptAvailable() }));
  app.put('/api/tiers/:id', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const error = setTier((req.params as any).id, String(b.model ?? ''), String(b.effort ?? ''), MODELS.map((m) => m.id), EFFORTS);
    if (error) return bad(reply, error);
    return { tiers: getTiers() };
  });

  // Watches (watches.ts): the page's list, and the user's add, change, pause and remove.
  app.get('/api/projects/:id/watches', async (req) => ({ watches: listWatches((req.params as any).id), builtins: Object.entries(BUILTINS).map(([id, b]) => ({ id, label: b.label, unit: b.unit })) }));
  app.post('/api/projects/:id/watches', async (req, reply) => {
    const res = setWatch((req.params as any).id, (req.body ?? {}) as WatchInput, USER_NAME, true);
    if ('error' in res) return bad(reply, res.error);
    return { watch: res.watch ? watchView(res.watch) : null };
  });
  /** The user approves a watch's command as it is now. */
  app.post('/api/projects/:id/watches/:wid/approve', async (req, reply) => {
    const w = get('SELECT project_id FROM watches WHERE id = ?', (req.params as any).wid);
    if (!w || w.project_id !== (req.params as any).id) return bad(reply, 'No such watch', 404);
    const err = approveWatch((req.params as any).wid);
    return err ? bad(reply, err) : { ok: true };
  });
  app.get('/api/disk/status', async () => diskStatus());
  // The Disk page: free space, and what projects, worktrees, registered folders, Helm, Nix and /tmp take (server/diskusage.ts).
  app.get('/api/disk', async () => ({ status: diskStatus(), usage: await diskUsage(), history: reduceState() }));
  // System › Disk's Clean up for one project (server/diskclean.ts): without confirm, what would go and what stays;
  // with confirm (the paths and test builds the plan listed), removes exactly those.
  app.post('/api/projects/:id/disk/clean', async (req, reply) => {
    const id = (req.params as any).id;
    if (!getProject(id)) return bad(reply, 'No such project', 404);
    const c = (req.body as any)?.confirm;
    if (!c) return cleanupPlan(id);
    const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);
    return runCleanup(id, { paths: list(c.paths), builds: list(c.builds) });
  });
  app.post('/api/disk/refresh', async () => {
    void tick();
    return { status: diskStatus(), usage: await diskUsage(true) };
  });
  app.put('/api/disk/settings', async (req, reply) => {
    const error = saveDiskSettings(req.body);
    if (error) return bad(reply, error);
    bus.publish({ type: 'disk' });
    return diskStatus();
  });

  app.get('/api/version', async () => versionInfo(runnerStatus()));
  // The open Update Helm request (batchclerk.ts files one at a time, in Helm's own project): shown with Update on the Helm page.
  app.get('/api/version/request', async () => {
    const r = get("SELECT i.* FROM inbox i JOIN projects p ON p.id = i.project_id WHERE i.status = 'open' AND p.archived = 0 AND json_extract(i.payload, '$.update_batch') = 1 ORDER BY i.created_at DESC LIMIT 1");
    return { item: r ? inboxView(r) : null };
  });

  // "Don't restart": end a restart of the agents (or the first deploy's switch) that waits for them; nothing rolls back.
  // "Switch to two services now": Helm still runs as one process though the system defines the two services.
  app.post('/api/version/adopt', async (_req, reply) => {
    const error = await startAdopt();
    if (error) return bad(reply, error, 409);
    return versionInfo(runnerStatus());
  });

  app.post('/api/version/end-wait', async (_req, reply) => {
    const error = await endWait();
    if (error) return bad(reply, error, 409);
    return versionInfo(runnerStatus());
  });

  // "Restart agents now" during an update that waits for them, or apply a changed system configuration when idle.
  app.post('/api/version/restart-agents', async (_req, reply) => {
    const error = await restartAgents();
    if (error) return bad(reply, error, 409);
    return versionInfo(runnerStatus());
  });

  for (const kind of ['update', 'rollback'] as const) {
    app.post(`/api/version/${kind}`, async (_req, reply) => {
      const error = await startLiveUpdate(kind);
      if (error) return bad(reply, error, 409);
      return versionInfo(runnerStatus());
    });
  }

  // ---------- live updates ----------

  // Open streams end when the server stops (preClose): browsers reconnect to the next one at once. Left open, they would
  // hold the stop for its whole timeout, and a web-only update would take that long instead of a second.
  const streams = new Set<import('node:http').ServerResponse>();
  app.addHook('preClose', async () => {
    for (const res of streams) res.end();
    streams.clear();
  });
  app.get('/api/stream', (req, reply) => {
    reply.hijack();
    const res = reply.raw;
    streams.add(res);
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write('retry: 2000\n\n');
    const unsubscribe = bus.subscribe((msg) => res.write(`data: ${JSON.stringify(msg)}\n\n`));
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    req.raw.on('close', () => {
      clearInterval(ping);
      unsubscribe();
      streams.delete(res);
    });
  });

  // ---------- reference data ----------

  app.get('/api/meta', async () => ({
    models: MODELS,
    projectsRoot: config.projectsRoot,
    home: homedir(),
    liveAgents: liveCount(),
  }));

  /** The prompt that makes a session in another tool hand its project over to Helm (server/handoff.ts). */
  app.get('/api/handoff', async () => handoffInfo());

  /** Folder browser for picking an existing repository. */
  app.get('/api/fs', async (req, reply) => {
    const q = req.query as { path?: string };
    const path = resolve(q.path || homedir());
    if (!existsSync(path) || !statSync(path).isDirectory()) return bad(reply, 'Not a folder');
    const dirs: { name: string; path: string; git: boolean }[] = [];
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const full = join(path, entry.name);
      dirs.push({ name: entry.name, path: full, git: existsSync(join(full, '.git')) });
    }
    dirs.sort((a, b) => a.name.localeCompare(b.name));
    const parent = dirname(path);
    return { path, parent: parent === path ? null : parent, git: existsSync(join(path, '.git')), dirs };
  });

  // ---------- projects ----------

  app.get('/api/projects', async () => ({ projects: projectSummaries() }));

  // Every task and discussion awaiting the user's response, across projects, grouped by project (the top bar's
  // "Needs you"). The same rows the Tasks and Discussions lists show; count is the number of open requests.
  // The global Home (web/src/overview.tsx): a card per project and the digest across them.
  app.get('/api/overview', async () => overview());
  // The global Gallery (web/src/gallery.tsx): every preview's latest version across projects, newest first, with its
  // project and task; a big page's content is left out (its thumbnail is a text card from the title).
  // Newest first, FIRST_PAGE at a time (server/pages.ts): ?before=<cursor> for the next page.
  app.get('/api/gallery', async (req) => {
    const before = parseCursor((req.query as any)?.before);
    const rows = all(
      `SELECT p.id, p.project_id, p.agent_id, p.kind, p.title, p.caption, p.file, CASE WHEN length(p.content) > 4000 THEN NULL ELSE p.content END AS content, p.created_at, p.task_id, p.version,
         pr.name AS project_name, t.title AS task_title
       FROM previews p JOIN projects pr ON pr.id = p.project_id AND pr.archived = 0 LEFT JOIN tasks t ON t.id = p.task_id
       ${before ? 'WHERE (p.created_at < ? OR (p.created_at = ? AND p.id < ?))' : ''}
       ORDER BY p.created_at DESC, p.id DESC LIMIT ?`,
      ...(before ? [before.at, before.at, before.id] : []), FIRST_PAGE + 1,
    );
    const items = rows.slice(0, FIRST_PAGE);
    const last = items[items.length - 1];
    return { items, cursor: rows.length > FIRST_PAGE && last ? cursorOf(last.created_at, last.id) : null };
  });
  app.get('/api/needs', async () => needingResponse((t) => (t.kind === 'discussion' ? discussionView(t) : taskView(t))));

  // The open requests themselves, as the inbox listed them; kept for anything still asking for this path.
  // Deferred requests' reminders (reminders.ts): change when one comes, or stop it.
  app.post('/api/reminders/:id', async (req, reply) => {
    const when = String(((req.body ?? {}) as { when?: unknown }).when ?? '');
    if (!['hour', 'tomorrow', 'session', 'never'].includes(when)) return bad(reply, 'when is hour, tomorrow, session or never.');
    const err = setReminder((req.params as { id: string }).id, when as 'hour');
    return err ? bad(reply, err) : { ok: true };
  });

  app.get('/api/inbox', async () => ({
    deferred: pendingReminders(),
    // The same list every project view and task page reads (reqstate.ts openRequestRows).
    items: openRequestRows().map(inboxView),
  }));

  app.post('/api/projects', async (req, reply) => {
    const body = (req.body ?? {}) as {
      mode?: 'new' | 'existing' | 'clone';
      name?: string;
      path?: string;
      gitUrl?: string;
      brief?: string;
      templateId?: string;
      autonomy?: string;
    };
    let path: string;
    let name = (body.name ?? '').trim();

    if (body.mode === 'existing') {
      if (!body.path) return bad(reply, 'Pick a folder.');
      path = resolve(body.path);
      if (!existsSync(path) || !statSync(path).isDirectory()) return bad(reply, `Folder not found: ${path}`);
      name ||= basename(path);
    } else if (body.mode === 'clone') {
      const url = (body.gitUrl ?? '').trim();
      if (!url) return bad(reply, 'Give a repository URL.');
      name ||= basename(url).replace(/\.git$/, '');
      path = join(config.projectsRoot, slug(name));
      if (existsSync(path)) return bad(reply, `${path} already exists. Open it as an existing folder instead.`);
      mkdirSync(config.projectsRoot, { recursive: true });
      try {
        await exec('git', ['clone', '--', url, path], { timeout: 15 * 60 * 1000 });
      } catch (err: any) {
        return bad(reply, `git clone failed: ${String(err?.stderr || err?.message || err).trim().slice(0, 600)}`);
      }
    } else {
      if (!name) return bad(reply, 'Give the project a name.');
      path = join(config.projectsRoot, slug(name));
      if (existsSync(path) && readdirSync(path).length) return bad(reply, `${path} already exists and is not empty. Open it as an existing folder instead.`);
      mkdirSync(path, { recursive: true });
      await exec('git', ['init'], { cwd: path }).catch(() => {});
    }

    const already = get('SELECT id FROM projects WHERE path = ? AND archived = 0', path);
    if (already) return bad(reply, 'That folder is already a Helm project.');

    // Every project has a director and Helm's builders (dispatch.ts): no team to choose.
    const structure = defaultStructure();
    const id = newId('pr');
    run(
      // A new project goes to the end of the list.
      'INSERT INTO projects (id, name, path, description, phase, autonomy, structure, position, created_at, updated_at, permission_answerer, mode, mode_since) VALUES (?,?,?,?,?,?,?,(SELECT COALESCE(MAX(position), 0) + 1 FROM projects),?,?,?,?,?)',
      id, name, path, '', 'Setup', AUTONOMY.includes(body.autonomy ?? '') ? body.autonomy : 'auto', JSON.stringify(structure), now(), now(),
      // New projects have the director answer routine permission requests; older ones keep asking the user (db.ts).
      ANSWERERS.includes((body as any).permission_answerer) ? (body as any).permission_answerer : 'director',
      // New projects run only what the user schedules (projectmode.ts); older ones keep Autopilot (the column's default).
      DEFAULT_MODE, now(),
    );
    // Its history starts now: there is nothing older to group into sessions.
    run('UPDATE projects SET sessions_backfilled = 1 WHERE id = ?', id);
    const project = getProject(id)!;
    const handoff = body.mode === 'new' ? null : handoffState(project).file;
    addJournal(
      id, null, 'milestone', 'Project created',
      (body.mode === 'clone' ? `Cloned from ${body.gitUrl}` : body.mode === 'existing' ? `Opened existing folder ${path}` : `New folder ${path}`) +
        (handoff ? `. It has a handoff file from a previous session (${handoff.name}).` : ''),
    );
    const root = rootAgent(project);
    const brief = (body.brief ?? '').trim();
    if (brief) await sendToAgent(root.id, brief, { kind: 'user', name: 'You' });
    // A folder brought in with code and no Spec: the director asks once whether to build one (specwork.ts).
    if (body.mode !== 'new' && hasCode(readdirSync(path))) {
      createRequest({ projectId: id, agentId: root.id, kind: 'question', title: CREATE_QUESTION.title, body: CREATE_QUESTION.body, options: [{ label: CREATE_QUESTION.yes }, { label: 'Not now', defer: true }], payload: { act: { kind: 'spec_create', target: id, option: CREATE_QUESTION.yes } }, importance: 3, blocking: false });
    }
    bus.publish({ type: 'projects' });
    return { id };
  });

  /** What reference chips show: GET /api/refs?ids=task_x,doc_y (see server/refs.ts). */
  app.get('/api/refs', async (req) => resolveRefs(String((req.query as any)?.ids ?? '').split(',').map((s) => s.trim()).filter(Boolean)));

  /**
   * The project's state is the heaviest read (every task's view, ~100 ms on a large project) and every open page asks
   * for it after each change. Computed once per change: kept, serialized, until a stream message for the project (or
   * one for all projects) says it changed, and at most STATE_TTL_MS for what only time changes (presence, stalls).
   * The cache drops entries before the stream reaches browsers (this subscriber was added first), so their refetch
   * always gets the new state.
   */
  const STATE_TTL_MS = 5_000;
  const stateCache = new Map<string, { at: number; json: string }>();
  bus.subscribe((m) => {
    if (m.type === 'event') return; // transcript rows: agent changes come with a project message of their own
    if ('projectId' in m) stateCache.delete(m.projectId);
    else stateCache.clear();
  });
  app.get('/api/projects/:id', async (req, reply) => {
    const id = (req.params as any).id as string;
    const hit = stateCache.get(id);
    if (hit && Date.now() - hit.at < STATE_TTL_MS) return reply.type('application/json').send(hit.json);
    const at = Date.now();
    const body = projectStateView(id);
    if (!body) return bad(reply, 'No such project', 404);
    const json = JSON.stringify(body);
    stateCache.set(id, { at, json });
    return reply.type('application/json').send(json);
  });
  const projectStateView = (id: string) => {
    const state = projectState(id);
    return state ? { ...state, ...firstLists(id, state.project.structure), coldDaysDefault: DEFAULT_COLD_DAYS, idleMinutesDefault: DEFAULT_IDLE_MINUTES, presence: presenceView(id), mode: modeView(id), attention: attention(id), docs: state.docs.map(docView), ...specState(id), specWork: specWorkState(id), handoff: handoffState(state.project), discussions: listDiscussions(id), request_holders: requestHolders(id), xthreads: crossLines(id), peer_threads: (get("SELECT COUNT(*) AS n FROM tasks WHERE project_id = ? AND system_thread = 'peer' AND state != 'archived'", id)?.n as number) ?? 0, request_records: all('SELECT id, title, state, inbox_archive FROM tasks WHERE project_id = ? AND (requests_agent_id IS NOT NULL OR inbox_archive = 1 OR system_thread = \'helm\') ORDER BY inbox_archive, updated_at DESC', id), filed: filedLinks(id), hosts: projectHostViews(id), jobs: runningJobs(id), job_queue: projectQueue(id), reports: reportSummary(id), consults: openConsultViews(id), dashboards: dashboardSummary(id), releases: releaseSummary(id), own_helm: isOwnHelm(getProject(id)?.path) } : null;
  };

  /**
   * The project's mode (projectmode.ts), changed only here, by the user: set (mode: running, queue_only, winding_down
   * or stopped; agents: which of the interrupted agents resume when leaving Stopped, default all), or the older
   * wind_down, stop and resume. GET gives what a change would affect, for the confirmations.
   */
  app.get('/api/projects/:id/mode', async (req, reply) => {
    const id = (req.params as any).id as string;
    if (!getProject(id)) return bad(reply, 'No such project', 404);
    return { ...modeView(id), counts: modeCounts(id) };
  });
  app.post('/api/projects/:id/mode', async (req, reply) => {
    const id = (req.params as any).id as string;
    if (!getProject(id)) return bad(reply, 'No such project', 404);
    const b = (req.body ?? {}) as Record<string, any>;
    const note = typeof b.note === 'string' ? b.note : '';
    const err =
      b.action === 'set' ? await changeMode(id, b.mode, note, b.agents)
      : b.action === 'wind_down' ? await windDown(id, note)
      : b.action === 'stop' ? await stopAll(id, note)
      : b.action === 'resume' ? await resumeProject(id, b.agents)
      : 'Say what to do: set (with mode), wind_down, stop or resume.';
    if (err) return bad(reply, err, 409);
    return modeView(id);
  });

  // The GitHub line on Home (github.ts): cached 10 minutes per project; null with no repository or when gh fails.
  const githubLines = lineCache((id: string) => {
    const p = get('SELECT path, github_repo FROM projects WHERE id = ?', id);
    return p ? fetchLine(p.path, p.github_repo) : Promise.resolve(null);
  });
  app.get('/api/projects/:id/github', async (req) => ({ line: await githubLines.get((req.params as any).id as string) }));

  app.patch('/api/projects/:id', async (req, reply) => {
    const id = (req.params as any).id as string;
    const project = getProject(id);
    if (!project) return bad(reply, 'No such project', 404);
    const body = (req.body ?? {}) as Record<string, any>;
    // Check everything before writing anything, so a bad field leaves the project as it was.
    if (body.session_idle_minutes !== undefined && body.session_idle_minutes !== null && !(Number.isInteger(body.session_idle_minutes) && body.session_idle_minutes >= 5 && body.session_idle_minutes <= 720)) {
      return bad(reply, 'A session ends after a whole number of minutes from 5 to 720, or empty for the default.');
    }
    if (body.autonomy !== undefined && !AUTONOMY.includes(body.autonomy)) return bad(reply, `Autonomy must be one of ${AUTONOMY.join(', ')}.`);
    if (body.permission_answerer !== undefined && !ANSWERERS.includes(body.permission_answerer)) return bad(reply, `Who answers permission requests must be one of ${ANSWERERS.join(', ')}.`);
    if (body.triage_minutes !== undefined && body.triage_minutes !== null && !(Number.isInteger(body.triage_minutes) && body.triage_minutes >= 1 && body.triage_minutes <= 240)) {
      return bad(reply, 'The director has 1 to 240 minutes to decide, or empty for the default.');
    }
    if (body.github_repo !== undefined && body.github_repo !== null && body.github_repo !== '' && !parseGitHubRepo(String(body.github_repo))) {
      return bad(reply, 'The GitHub repository is owner/name or its github.com address, or empty for the checkout\'s origin.');
    }
    if (body.cold_days !== undefined && body.cold_days !== null && !(Number.isInteger(body.cold_days) && body.cold_days >= 1 && body.cold_days <= 365)) {
      return bad(reply, 'Cold after must be a whole number of days from 1 to 365, or empty for the default.');
    }
    tx(() => {
      if (body.cold_days !== undefined) run('UPDATE projects SET cold_days = ? WHERE id = ?', body.cold_days, id);
      if (body.github_repo !== undefined) run('UPDATE projects SET github_repo = ? WHERE id = ?', parseGitHubRepo(body.github_repo ? String(body.github_repo) : null), id);
      if (body.session_idle_minutes !== undefined) run('UPDATE projects SET session_idle_minutes = ? WHERE id = ?', body.session_idle_minutes, id);
      if (body.permission_answerer !== undefined) run('UPDATE projects SET permission_answerer = ? WHERE id = ?', body.permission_answerer, id);
      if (body.triage_minutes !== undefined) run('UPDATE projects SET triage_minutes = ? WHERE id = ?', body.triage_minutes, id);
      for (const key of ['name', 'description', 'phase', 'autonomy'] as const) {
        if (typeof body[key] === 'string' && body[key].trim()) run(`UPDATE projects SET ${key} = ? WHERE id = ?`, body[key].trim(), id);
      }
    });
    if (body.github_repo !== undefined) githubLines.forget(id);
    if (typeof body.archived === 'boolean') {
      run('UPDATE projects SET archived = ? WHERE id = ?', body.archived ? 1 : 0, id);
      if (body.archived) {
        for (const a of all("SELECT id FROM agents WHERE project_id = ? AND status IN ('working','waiting')", id)) await interruptAgent(a.id);
        const held = all('SELECT DISTINCT host_id FROM host_claims WHERE project_id = ?', id).map((r) => r.host_id);
        run('DELETE FROM host_claims WHERE project_id = ?', id);
        hostsChanged(held);
      }
    }
    touchProject(id);
    return { ok: true };
  });

  /** Permission requests decided on the user's behalf (server/triage.ts), newest first. */
  app.get('/api/projects/:id/decisions', async (req, reply) => {
    const id = (req.params as any).id as string;
    return getProject(id) ? { decisions: decisionsFor(id), rules: rulesFor(id), defaultMinutes: DEFAULT_TRIAGE_MINUTES } : bad(reply, 'No such project', 404);
  });

  /** The user revokes an always-allow rule the director made: it stops matching at the agent's next request. */
  app.post('/api/projects/:id/rules/:rule/revoke', async (req, reply) => {
    const { id, rule } = req.params as any;
    const err = revokeRule(id, rule);
    return err ? bad(reply, err) : { ok: true };
  });

  // ---------- sessions (server/sessions.ts) ----------

  /** Sessions and away periods, newest first, with summaries and headline counts; before= pages back. */
  app.get('/api/projects/:id/sessions', async (req, reply) => {
    const id = (req.params as any).id as string;
    if (!getProject(id)) return bad(reply, 'No such project', 404);
    const q = req.query as { before?: string; limit?: string };
    // digest: Home's "since you were last here" (server/digest.ts), with the first page only.
    return { periods: listPeriods(id, { before: q.before ? Number(q.before) : undefined, limit: q.limit ? Number(q.limit) : undefined }), presence: presenceView(id), ...(q.before ? {} : { digest: digest(id) }) };
  });

  /** One session or away period with everything attributed to it. */
  app.get('/api/projects/:id/sessions/:period', async (req, reply) => {
    const { id, period } = req.params as any;
    const p = getPeriod(id, period);
    return p ?? bad(reply, 'No such session or away period', 404);
  });

  /** "I'm stepping away": the open session ends now and the director carries on alone. */
  app.post('/api/projects/:id/away', async (req, reply) => {
    const id = (req.params as any).id as string;
    if (!getProject(id)) return bad(reply, 'No such project', 404);
    stepAway(id);
    return { ok: true, presence: presenceView(id) };
  });

  /** Read-only: per role, the instructions Helm generates and the helm tools it gets. */
  app.get('/api/projects/:id/team', async (req, reply) => {
    const project = getProject((req.params as any).id);
    if (!project) return bad(reply, 'No such project', 404);
    // What agents get is the runner's to say: split, its build may be older than this web service's (server/runner.ts).
    if (processRole() !== 'web') return { ...teamDetails(project), from: null };
    const answer = await askRunner<ReturnType<typeof teamDetails>>('team-details', { projectId: project.id });
    if (answer) return { ...answer, from: 'runner' };
    return { ...teamDetails(project), from: 'dashboard', runnerRev: runnerStatus().rev, dashboardRev: VERSION.rev };
  });

  /** Removes the project from Helm. The folder on disk is left alone. */
  app.delete('/api/projects/:id', async (req, reply) => {
    const id = (req.params as any).id as string;
    if (!getProject(id)) return bad(reply, 'No such project', 404);
    for (const a of all('SELECT id FROM agents WHERE project_id = ?', id)) await closeAgent(a.id, 'closed');
    for (const p of all('SELECT * FROM previews WHERE project_id = ?', id)) {
      deletePreviewFiles(p);
      deletePreviewVersionFiles(p.id);
    }
    run('DELETE FROM projects WHERE id = ?', id);
    deleteProjectAttachments(id);
    bus.publish({ type: 'projects' });
    bus.publish({ type: 'hosts' });
    return { ok: true };
  });

  /** Message the project's top-level agent. */
  /** The user's order of the project list: ids top to bottom. Projects left out keep their place. */
  app.post('/api/projects/order', async (req, reply) => {
    const ids = (req.body as { ids?: unknown })?.ids;
    if (!Array.isArray(ids) || !ids.every((i) => typeof i === 'string')) return bad(reply, 'Send ids: the projects in their new order.');
    tx(() => ids.forEach((id, i) => run('UPDATE projects SET position = ? WHERE id = ?', i + 1, id)));
    bus.publish({ type: 'projects' });
    return { ok: true };
  });

  app.post('/api/projects/:id/message', async (req, reply) => {
    const project = getProject((req.params as any).id);
    if (!project) return bad(reply, 'No such project', 404);
    const text = String((req.body as any)?.text ?? '').trim();
    const files = pendingAttachments(project.id, (req.body as any)?.attachments);
    if ('error' in files) return bad(reply, files.error);
    if (!text && !files.rows.length) return bad(reply, 'Empty message');
    const root = rootAgent(project);
    // From the chat (web/src/chat.tsx): what the user was looking at, for the director to read with it.
    await sendToAgent(root.id, text, { kind: 'user', name: 'You' }, files.rows, true, contextBlock(project.id, (req.body as any)?.context));
    return { agentId: root.id };
  });

  /** The handoff card on the Overview: send HANDOFF.md to the director, or dismiss it. Either way it is not offered again until the file changes. */
  app.post('/api/projects/:id/handoff', async (req, reply) => {
    const project = getProject((req.params as any).id);
    if (!project) return bad(reply, 'No such project', 404);
    const action = String((req.body as any)?.action ?? '');
    if (action !== 'send' && action !== 'dismiss') return bad(reply, 'Action must be send or dismiss.');
    const { file } = handoffState(project);
    if (!file) return bad(reply, 'This project has no handoff file.');
    markHandoffSeen(project.id, file.mtime);
    if (action === 'send') await sendToAgent(rootAgent(project).id, HANDOFF_MESSAGE, { kind: 'user', name: 'You' });
    touchProject(project.id);
    return { ok: true };
  });

  // ---------- agents ----------

  app.get('/api/agents/:id', async (req, reply) => {
    const agent = getAgent((req.params as any).id);
    return agent ? { agent: agentView(agent) } : bad(reply, 'No such agent', 404);
  });

  app.get('/api/agents/:id/events', async (req, reply) => {
    const agent = getAgent((req.params as any).id);
    if (!agent) return bad(reply, 'No such agent', 404);
    const q = req.query as { before?: string; limit?: string; view?: string };
    const list = q.view === 'conversation' ? listDialogue : listEvents;
    return { events: list(agent.id, q.before ? Number(q.before) : null, Math.min(Number(q.limit ?? 200), 500)) };
  });

  app.post('/api/agents/:id/message', async (req, reply) => {
    const agent = getAgent((req.params as any).id);
    if (!agent) return bad(reply, 'No such agent', 404);
    const text = String((req.body as any)?.text ?? '').trim();
    const files = pendingAttachments(agent.project_id, (req.body as any)?.attachments);
    if ('error' in files) return bad(reply, files.error);
    if (!text && !files.rows.length) return bad(reply, 'Empty message');
    await sendToAgent(agent.id, text, { kind: 'user', name: 'You' }, files.rows);
    // Stopped: only the director answers; a message to another agent waits for Resume (projectmode.ts).
    return { ok: true, held: isStopped(agent.project_id) && !!agent.parent_id };
  });

  app.post('/api/agents/:id/stop', async (req, reply) => {
    const agent = getAgent((req.params as any).id);
    if (!agent) return bad(reply, 'No such agent', 404);
    await interruptAgent(agent.id);
    return { ok: true };
  });

  app.post('/api/agents/:id/resume', async (req, reply) => {
    const agent = getAgent((req.params as any).id);
    if (!agent) return bad(reply, 'No such agent', 404);
    await sendToAgent(agent.id, '<helm-note>Your previous turn was cut short. Pick up where you left off: check your worklist and the state of the files first.</helm-note>', { kind: 'system', name: 'Helm' });
    return { ok: true };
  });

  // A resume scheduled for when a usage limit resets (agenterrors.ts): cancelled, its entry goes back under Needs you.
  app.post('/api/agents/:id/cancel-resume', async (req, reply) => {
    const agent = getAgent((req.params as any).id);
    if (!agent) return bad(reply, 'No such agent', 404);
    const err = cancelResume(agent.id);
    return err ? bad(reply, err) : { ok: true };
  });

  app.post('/api/agents/:id/close', async (req, reply) => {
    const agent = getAgent((req.params as any).id);
    if (!agent) return bad(reply, 'No such agent', 404);
    await closeAgent(agent.id, 'closed');
    return { ok: true };
  });

  // ---------- telemetry (install-wide: the user's page only; directors see their own project through a tool) ----------

  const telemetryFilter = (q: Record<string, any>): TelemetryFilter => ({
    project: typeof q.project === 'string' && q.project ? q.project : null,
    tier: typeof q.tier === 'string' && q.tier ? q.tier : null,
    mode: typeof q.mode === 'string' && q.mode ? q.mode : null,
    period: q.period === 'week' ? 'week' : 'day',
    // Every view counts from each project's last reset (telemetryreset.ts) unless all=1 ("Show all time").
    allTime: q.all === '1',
  });
  app.get('/api/telemetry', async (req) => telemetrySummary(telemetryFilter((req.query ?? {}) as Record<string, any>)));
  // Start the views fresh, for one project or all (no project): recorded, nothing deleted.
  app.post('/api/telemetry/reset', async (req, reply) => {
    const project = (req.body as any)?.project;
    if (project != null && (typeof project !== 'string' || !getProject(project))) return bad(reply, 'No such project', 404);
    const r = recordReset(project || null, 'user');
    bus.publish({ type: 'projects' });
    return { ok: true, reset: r };
  });
  // What agents spend their time on (activitystats.ts): per project unless combine=1, filters who and tier.
  app.get('/api/telemetry/activity', async (req) => {
    const q = (req.query ?? {}) as Record<string, string | undefined>;
    return { projects: activityView({ project: q.project || null, who: q.who || null, tier: q.tier || null, combine: q.combine === '1', allTime: q.all === '1' }) };
  });
  // Rework, repeats and unused speed (rework.ts), per project.
  app.get('/api/telemetry/rework', async (req) => {
    const q = (req.query ?? {}) as Record<string, string | undefined>;
    return { projects: reworkView(q.project || null, periodsOf(q.period === 'week' ? 'week' : 'day'), q.all === '1') };
  });
  // Focus (focus.ts): where time to ship goes beyond the work, last 7 days, ranked; one project or all.
  app.get('/api/telemetry/focus', async (req) => {
    const q = (req.query ?? {}) as Record<string, string | undefined>;
    return focusCached({ project: q.project || null, allTime: q.all === '1' });
  });
  // The page's tokens by tier and time finding code, each project from its last reset unless all=1.
  app.get('/api/telemetry/extra', async (req) => {
    const all_ = ((req.query ?? {}) as Record<string, string | undefined>).all === '1';
    return { by_tier: tokensByTier(undefined, !all_), finding: findingStats(!all_) };
  });
  app.get('/api/telemetry.csv', async (req, reply) => {
    reply.header('content-type', 'text/csv; charset=utf-8');
    reply.header('content-disposition', 'attachment; filename="helm-telemetry.csv"');
    return telemetryCsv(telemetryFilter((req.query ?? {}) as Record<string, any>));
  });

  // ---------- hosts ----------

  app.get('/api/hosts', async () => ({
    hosts: allHostViews(),
    workspaces: workspacesView(),
    projects: all('SELECT id, name FROM projects WHERE archived = 0 ORDER BY position, created_at'),
  }));

  /** Remove a job's workspace on its host (hostwork.ts: only ever inside Helm's root there). */
  app.delete('/api/host-workspaces/:id', async (req, reply) => {
    const err = await removeWorkspace((req.params as any).id);
    if (err) return bad(reply, err, err.startsWith('No such') ? 404 : 400);
    bus.publish({ type: 'hosts' });
    return { ok: true };
  });

  /** Add a host; with projectId it is attached to that project at once. */
  app.post('/api/hosts', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, any>;
    const res = hostFields(b);
    if ('error' in res) return bad(reply, res.error);
    if (b.projectId && !getProject(b.projectId)) return bad(reply, 'No such project', 404);
    const host = createHost(res.fields);
    if (b.projectId) attachHost(b.projectId, host.id);
    else hostsChanged([host.id]);
    void checkHost(host.id, true);
    return { id: host.id };
  });

  app.patch('/api/hosts/:id', async (req, reply) => {
    const host = getHost((req.params as any).id);
    if (!host) return bad(reply, 'No such host', 404);
    const res = hostFields((req.body ?? {}) as Record<string, any>, host);
    if ('error' in res) return bad(reply, res.error);
    updateHost(host, res.fields);
    hostsChanged([host.id]);
    if ('ssh_target' in res.fields || 'port' in res.fields) void checkHost(host.id, true);
    return { ok: true };
  });

  /** Refused for a host that is attached or claimed unless the request says confirm. */
  app.delete('/api/hosts/:id', async (req, reply) => {
    const host = getHost((req.params as any).id);
    if (!host) return bad(reply, 'No such host', 404);
    if (host.is_local) return bad(reply, 'This machine is always available to every project and cannot be removed.');
    const confirm = String((req.query as any)?.confirm ?? '') === '1';
    const projects = Number(get('SELECT COUNT(*) AS n FROM project_hosts WHERE host_id = ?', host.id)?.n ?? 0);
    const claims = Number(get('SELECT COUNT(*) AS n FROM host_claims WHERE host_id = ?', host.id)?.n ?? 0);
    if ((projects || claims) && !confirm) {
      const parts = [projects && `attached to ${projects} ${projects === 1 ? 'project' : 'projects'}`, claims && `claimed by ${claims} ${claims === 1 ? 'agent' : 'agents'}`].filter(Boolean);
      return reply.code(409).send({ error: `${host.name} is ${parts.join(' and ')}. Confirm to remove it anyway.`, needsConfirm: true });
    }
    deleteHost(host);
    return { ok: true };
  });

  /** The open Hosts page's heartbeat: a live sample of every host, at most every 15 s (hosts.ts sampleForPage). */
  app.post('/api/hosts/sample', async () => ({ sampled: sampleForPage() }));

  app.post('/api/hosts/:id/check', async (req, reply) => {
    const host = getHost((req.params as any).id);
    if (!host) return bad(reply, 'No such host', 404);
    await checkHost(host.id, true);
    return { ok: true };
  });

  app.post('/api/projects/:id/hosts', async (req, reply) => {
    const project = getProject((req.params as any).id);
    if (!project) return bad(reply, 'No such project', 404);
    const host = getHost(String((req.body as any)?.hostId ?? ''));
    if (!host) return bad(reply, 'No such host', 404);
    if (!host.is_local) attachHost(project.id, host.id);
    return { ok: true };
  });

  /** Detaching drops this project's claims on the host. */
  app.delete('/api/projects/:id/hosts/:hostId', async (req, reply) => {
    const { id, hostId } = req.params as any;
    if (!getProject(id)) return bad(reply, 'No such project', 404);
    const host = getHost(hostId);
    if (!host) return bad(reply, 'No such host', 404);
    if (host.is_local) return bad(reply, 'This machine is always available to every project.');
    detachHost(id, host.id);
    return { ok: true };
  });

  // ---------- requests to the user (answered on their task or discussion) ----------

  // Where a request is shown: what a notification's stable route (#/p/<project>/request/<id>) resolves through, so it
  // keeps working whatever page shows requests. Only ids, never the request's text.
  app.get('/api/requests/:id/where', async (req, reply) => {
    const r = get('SELECT id, project_id, task_id FROM inbox WHERE id = ?', (req.params as any).id);
    if (!r) return bad(reply, 'No such request', 404);
    const home = r.task_id ? get('SELECT id, kind FROM tasks WHERE id = ?', r.task_id) : undefined;
    return { id: r.id, project_id: r.project_id, task_id: home?.id ?? null, home_kind: home ? (home.kind === 'discussion' ? 'discussion' : 'task') : null };
  });

  // One action whether answered from a list row or from the thread; /api/inbox/... is the old path, kept.
  for (const path of ['/api/requests/:id/answer', '/api/inbox/:id/answer']) {
    app.post(path, async (req, reply) => {
      const err = await answerInbox((req.params as any).id, (req.body ?? {}) as any);
      return err ? bad(reply, err, err.startsWith('No such') ? 404 : err.startsWith('Already') ? 409 : 400) : { ok: true };
    });
  }

  // ---------- docs ----------

  // Creating and editing entries, revisions and sections: see specapi.ts.

  /** The user's Begin and Stop buttons: change the status and tell the director to act on it. */
  for (const action of ['begin', 'stop'] as const) {
    app.post(`/api/docs/:id/${action}`, async (req, reply) => {
      const doc = get('SELECT * FROM docs WHERE id = ?', (req.params as any).id);
      if (!doc) return bad(reply, 'No such document', 404);
      if (!STEERABLE.includes(doc.kind)) return bad(reply, 'Only Spec entries can be begun or stopped.');
      const allowed = action === 'begin' ? ['proposed', 'paused'] : ['active'];
      if (!allowed.includes(doc.status)) return bad(reply, `This entry is ${doc.status}; ${action === 'begin' ? 'Begin' : 'Stop'} applies to ${allowed.join(' or ')} ones.`);
      const what = `the Spec entry "${doc.title}" (id ${doc.id})`;
      // The work itself is tracked as tasks linked to the goal: Begin lines one up or resumes them, Stop pauses the
      // active ones and takes the scheduled ones out of the queue (paused, remembering they were scheduled).
      const open = all(`SELECT * FROM tasks WHERE doc_id = ? AND state IN ('planning','waiting','scheduled','active','paused') ORDER BY position`, doc.id);
      const list = (ts: Row[]) => ts.map(taskRef).join(', ');
      let note: string | null;
      if (action === 'stop') {
        const active = open.filter((t) => t.state === 'active');
        const queued = open.filter((t) => t.state === 'scheduled');
        tx(() => {
          run('UPDATE docs SET status = ?, updated_at = ? WHERE id = ?', 'paused', now(), doc.id);
          for (const t of [...active, ...queued]) setTaskState(t, 'paused', USER, `you pressed Stop on the entry`);
        });
        // Nothing was running or lined up for it, so there is nothing for the director to wind down.
        note = active.length || queued.length
          ? `The user pressed Stop on ${what}. It is now paused` +
            (active.length ? `, and so ${active.length === 1 ? 'is' : 'are'} ${list(active)}` : '') +
            (queued.length ? `${active.length ? '; ' : ', and '}${list(queued)} ${queued.length === 1 ? 'was' : 'were'} taken out of the scheduled queue (now Paused; Begin puts ${queued.length === 1 ? 'it' : 'them'} back)` : '') +
            `. Wind down work on it: stop or redirect the agents working on it, do not take its tasks up, and leave it paused until they resume it.`
          : null;
      } else {
        const paused = open.filter((t) => t.state === 'paused');
        const verb = doc.status === 'paused' ? 'Resume' : 'Begin';
        if (paused.length) {
          // Tasks Stop took out of the queue go back into it; the rest were running and resume.
          const requeued = paused.filter((t) => t.paused_from === 'scheduled');
          const resumed = paused.filter((t) => t.paused_from !== 'scheduled');
          tx(() => {
            run('UPDATE docs SET status = ?, updated_at = ? WHERE id = ?', 'active', now(), doc.id);
            for (const t of paused) setTaskState(t, t.paused_from === 'scheduled' ? 'scheduled' : 'active', USER, `you pressed ${verb} on the entry`);
          });
          note =
            `The user pressed ${verb} on ${what}. It is now active` +
            (resumed.length ? `, and ${list(resumed)} ${resumed.length === 1 ? 'is' : 'are'} active again` : '') +
            (requeued.length ? `${resumed.length ? '; ' : ', and '}${list(requeued)} ${requeued.length === 1 ? 'is' : 'are'} back in the scheduled queue` : '') +
            `. Pick that work back up${requeued.length ? ' (scheduled tasks in queue order)' : ''}, or say in the task's thread what is missing.`;
        } else if (open.length) {
          run('UPDATE docs SET status = ?, updated_at = ? WHERE id = ?', 'active', now(), doc.id);
          note = `The user pressed ${verb} on ${what}. It is now active. It already has ${list(open)}; take them up in queue order, or say in the task's thread what is missing.`;
        } else {
          const task = tx(() => {
            run('UPDATE docs SET status = ?, updated_at = ? WHERE id = ?', 'active', now(), doc.id);
            return createTask(doc.project_id, { title: doc.title, description: `Lined up when you pressed ${verb} on the entry "${doc.title}".`, state: 'scheduled', doc_id: doc.id, origin: 'doc' }, USER);
          });
          note = `The user pressed ${verb} on ${what}. It is now active, and Helm lined up ${taskRef(task)} for it as Scheduled. Take it up in queue order: rewrite the task's description into a concrete plan, keep its state and driver true, or say in its thread (task_post) what is missing before you can.`;
        }
      }
      touchProject(doc.project_id);
      if (note) await tellDirector(doc.project_id, note);
      return { ok: true };
    });
  }

  app.delete('/api/docs/:id', async (req, reply) => {
    const doc = get('SELECT * FROM docs WHERE id = ?', (req.params as any).id);
    if (!doc) return bad(reply, 'No such document', 404);
    // Its tasks stay, unlinked: a task's doc_id never points at a document that is gone.
    const open = all(`SELECT * FROM tasks WHERE doc_id = ? AND state IN ('planning','waiting','scheduled','active','paused') ORDER BY position`, doc.id);
    tx(() => {
      run('UPDATE tasks SET doc_id = NULL, updated_at = ? WHERE doc_id = ?', now(), doc.id);
      run('DELETE FROM docs WHERE id = ?', doc.id);
      afterDocDeleted(doc, { author: 'user', name: 'You' });
    });
    touchProject(doc.project_id);
    const tasks = open.length
      ? ` Its open tasks stay, no longer linked to it: ${open.map((t) => `${taskRef(t)}, ${STATE_LABEL[t.state]}`).join('; ')}. Drop the ones that only served it (update_task) and carry on with the rest, or ask the user with ask_user on those tasks.`
      : '';
    if (doc.status === 'active' && STEERABLE.includes(doc.kind)) {
      await tellDirector(
        doc.project_id,
        `The user removed the Spec entry "${doc.title}" (id ${doc.id}), which was active. Stop work on it: stop or redirect the agents working on it.${tasks}`,
      );
    } else if (open.length) {
      await tellDirector(doc.project_id, `The user removed the Spec entry "${doc.title}" (id ${doc.id}).${tasks}`);
    }
    return { ok: true };
  });

  // ---------- previews & journal ----------

  app.delete('/api/previews/:id', async (req, reply) => {
    const p = get('SELECT * FROM previews WHERE id = ?', (req.params as any).id);
    if (!p) return bad(reply, 'No such preview', 404);
    deletePreviewFiles(p);
    deletePreviewVersionFiles(p.id);
    run('DELETE FROM previews WHERE id = ?', p.id);
    touchProject(p.project_id);
    return { ok: true };
  });

  /** A preview's versions, oldest first (the last is the latest); an old id grouped into it resolves to it. */
  app.get('/api/previews/:id/versions', async (req, reply) => {
    const id = resolvePreviewId((req.params as any).id);
    const versions = id ? previewVersions(id) : null;
    return versions ? { id, versions } : bad(reply, 'No such preview', 404);
  });

  app.post('/api/projects/:id/journal', async (req, reply) => {
    const project = getProject((req.params as any).id);
    if (!project) return bad(reply, 'No such project', 404);
    const b = (req.body ?? {}) as Record<string, any>;
    if (!String(b.title ?? '').trim()) return bad(reply, 'Give it a title.');
    addJournal(project.id, null, b.kind ?? 'note', String(b.title).trim(), String(b.body ?? ''));
    return { ok: true };
  });

  // Used by the seed script and handy for testing the gallery without an agent.
  app.post('/api/projects/:id/previews', async (req, reply) => {
    const project = getProject((req.params as any).id);
    if (!project) return bad(reply, 'No such project', 404);
    const res = addPreview(project, null, (req.body ?? {}) as any);
    // The For review rule applies to a preview from any path (pins.ts reviewNow).
    if (!('error' in res)) autoPin(res.id);
    return 'error' in res ? bad(reply, res.error) : res;
  });

  // Tasks and the Spec: registered last so the sign-in hook above covers them.
  registerPageApi(app, bad);
  registerTaskApi(app);
  registerRecurringApi(app);
  registerToolboxApi(app);
  registerReportApi(app);
  registerSpecApi(app);
  registerSearchApi(app);
  registerKnowledgeApi(app);
  registerGlossaryApi(app);
  registerProjectToolsApi(app);
  registerDashboardApi(app);
  registerReleaseApi(app);
  // Public, without the session (see the guard above): release download links.
  registerDownloadRoutes(app);
  registerAttachmentApi(app);
  registerSiteSubmit(app);
  registerAnnotationApi(app);
  registerIdeasApi(app);
  registerMapApi(app);
  registerAccountsApi(app);
  registerCodexApi(app);
}
