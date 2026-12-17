import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { lazyNamed, loadDashboards, loadTimeline } from './lazy';
const PinnedTiles = lazyNamed<{ s: import('./api').ProjectState }>(loadDashboards, 'PinnedTiles');
import { api, useLive } from './api';
import type { Discussion, InboxItem, Preview, ProjectState, Task } from './api';
import { AttachButton, AttachTray, useAttachDraft } from './attachments';
import { useStoredText } from './drafts';
import { AnnotateButton, openAnnotator } from './annotate';
import { openViewer } from './viewer';
import { ACTION_CHOICES, actOf, KIND_LABEL, LimitAll, answerRequest, appliesToAll, errorChoices, kindTone, wantsWhat } from './needs';
import { PreviewThumb, hasThumb, previewImage } from './preview';
export { previewImage };
import { HandoffCard } from './handoff';
import { workText } from './sessions';
import { openChat } from './chat';
import { InboxCard } from './inbox';
import { EdgeProgress, Icon, PlainRefs, Tag, href, openPreview, useAction, useTick } from './ui';
import { when } from './time';
import { SearchBox, SearchResults, openHomeSearch, useHomeSearchFocus, useSearchState } from './search';
import type { SearchBoxHandle } from './search';
import { ModeBanner } from './projectmode';
import { History } from './more';
import { Fold, jumpTo, openFold } from './fold';

/**
 * The project home: search, the GitHub repository's muted line (if any), then the project's
 * timeline (timeline.tsx: lanes on desktop, the day list on a phone), where running tasks show their host jobs and
 * tasks waiting on the user stand out. What needs the user is in the header's Needs you (project.tsx). The session
 * line and Step away are in More and the sidebar (sessions.tsx SessionFoot); other projects' threads are ↗ markers on
 * the timeline.
 */

type Row = Task | Discussion;
type Card =
  | { key: string; kind: 'request'; r: InboxItem; row: Row | null; blocking: boolean; importance: number; at: number }
  | { key: string; kind: 'plan' | 'stalled'; row: Task; blocking: boolean; importance: number; at: number };

const OPEN_REQUEST = ['open'];

/** Everything needing the user, most urgent first. */
export function triageCards(s: ProjectState): Card[] {
  // Request holders: the standing "Requests from …" of agents with no task (server/requests.ts).
  const rows: Row[] = [...s.tasks, ...s.discussions.filter((d) => d.kind !== 'task'), ...(s.request_holders ?? [])];
  const cards: Card[] = [];
  const seen = new Set<string>();
  for (const row of rows)
    for (const r of row.requests ?? [])
      if (OPEN_REQUEST.includes(r.status) && !seen.has(r.id)) {
        seen.add(r.id);
        cards.push({ key: r.id, kind: 'request', r, row, blocking: !!r.blocking, importance: r.importance ?? 3, at: r.created_at });
      }
  // Requests on no task or discussion (older ones, or a structure change).
  for (const r of s.inbox)
    if (OPEN_REQUEST.includes(r.status) && !seen.has(r.id)) {
      seen.add(r.id);
      cards.push({ key: r.id, kind: 'request', r, row: null, blocking: !!r.blocking, importance: r.importance ?? 3, at: r.created_at });
    }
  for (const t of s.tasks) {
    if (t.state === 'planning' && !t.needs_response) cards.push({ key: `plan-${t.id}`, kind: 'plan', row: t, blocking: false, importance: t.importance, at: t.updated_at });
    else if (t.state === 'active' && t.stalled && !t.needs_response) cards.push({ key: `stalled-${t.id}`, kind: 'stalled', row: t, blocking: false, importance: t.importance, at: t.updated_at });
  }
  return cards.sort((a, b) => Number(b.blocking) - Number(a.blocking) || b.importance - a.importance || a.at - b.at);
}

const HomeTimeline = lazyNamed<{ s: ProjectState }>(loadTimeline, 'HomeTimeline', <p className="muted">Loading the timeline…</p>);

/** `journal`: opened at #/p/<id>/overview/journal[/<entry or period>] (the old History page's links). */
export function ProjectHome({ s, journal }: { s: ProjectState; journal?: string }) {
  useTick();
  useEffect(() => {
    // With an entry or period the section scrolls to it itself (more.tsx History); else to the section.
    if (journal) openFold('home-journal');
    else if (journal !== undefined) jumpTo('#home-journal', { fold: 'home-journal' });
  }, [journal]);
  const [search, setSearch] = useSearchState(s.project.id, 'home');
  const box = useRef<SearchBoxHandle>(null);
  const openSearch = useCallback(() => openHomeSearch(setSearch, box.current), []);
  useHomeSearchFocus(openSearch);
  const fresh = !s.tasks.length && !s.discussions.length && !s.docs.length;

  return (
    <div className={`home3 home4 ${search.open ? 'searching' : ''}`}>
      <h1 className="sr-only">{s.project.name}</h1>
      <SearchBox ref={box} st={search} set={setSearch} />
      {search.open ? (
        <SearchResults s={s} st={search} set={setSearch} />
      ) : (
        <>
          <ModeBanner s={s} />
          <HandoffCard s={s} />
          {fresh ? (
            <StartCard />
          ) : (
            <>
              <GitHubLine pid={s.project.id} />
              <HomeTimeline s={s} />
            </>
          )}
          <PinnedTiles s={s} />
          {/* The project's journal (and its sessions), collapsed at the bottom: what the History page was. */}
          <div id="home-journal" className="home3-journal">
            <Fold kind="home-journal" title="Journal" openByDefault={false} className="flat-fold">
              <History s={s} focus={journal || undefined} />
            </Fold>
          </div>
        </>
      )}
    </div>
  );
}

type GitHub = { repo: string; url: string; unpushed: number | null; pushedAt: number | null; prs: number; issues: number; ci: { state: 'success' | 'failure' | 'running' | 'other'; url: string } | null };
const CI_TEXT = { success: 'CI passed', failure: 'CI failed', running: 'CI running', other: 'CI stopped' };

/**
 * The project's GitHub repository in one muted line (server/github.ts): the repo, unpushed commits, last push, open
 * pull requests and issues, the default branch's latest CI run. Nothing with no repository or while gh fails.
 */
function GitHubLine({ pid }: { pid: string }) {
  const g = useLive<{ line: GitHub | null }>(`/api/projects/${pid}/github`, (m) => m.type === 'project' && m.projectId === pid).data?.line;
  if (!g) return null;
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  const parts: React.ReactNode[] = [
    <a key="repo" href={g.url} target="_blank" rel="noreferrer">{g.repo}</a>,
    g.ci ? <a key="ci" className={`gh-ci ${g.ci.state}`} href={g.ci.url} target="_blank" rel="noreferrer">{CI_TEXT[g.ci.state]}</a> : null,
    g.unpushed ? <span key="unpushed">{g.unpushed} unpushed</span> : null,
    g.prs ? <a key="prs" href={`${g.url}/pulls`} target="_blank" rel="noreferrer">{plural(g.prs, 'PR', 'PRs')}</a> : null,
    g.issues ? <a key="issues" href={`${g.url}/issues`} target="_blank" rel="noreferrer">{plural(g.issues, 'issue', 'issues')}</a> : null,
    g.pushedAt ? <span key="push">pushed {when(g.pushedAt)}</span> : null,
  ].filter(Boolean);
  return (
    <p className="muted small github-line">
      {parts.map((p, i) => (
        <Fragment key={i}>
          <span className="gh-part">
            {p}
            {i < parts.length - 1 && ' ·'}
          </span>
          {i < parts.length - 1 && ' '}
        </Fragment>
      ))}
    </p>
  );
}
/**
 * A request's answer controls in a compact two-column grid: the main answer full width, the others side by side
 * (options: up to three stacked, more as a grid). On the home's card and at the top of the chat. Same call as
 * everywhere else (answerRequest), so answering here clears it in its thread too.
 */
export function RequestAnswers({ r, compact = false, onAnswered, openHref }: { r: InboxItem; compact?: boolean; onAnswered?: (what: string) => void; openHref?: string | null }) {
  const { busy, error, run } = useAction();
  // What is typed and the files attached are kept per request until it is answered (drafts.ts; shared with its card).
  const draftKey = `request:${r.id}`;
  const [text, setText] = useStoredText(draftKey);
  const [other, setOther] = useState(() => !!text.trim());
  const [all, setAll] = useState(true);
  const question = r.kind === 'question' || r.kind === 'action';
  const draft = useAttachDraft(question ? r.project_id : undefined, `request:${r.id}`, draftKey);
  const files = draft.ready.map((a) => a.id);
  const hold = busy || draft.uploading;
  const answer = async (body: { choice?: string; text?: string; all?: boolean; perform?: boolean }, said: string) => {
    const send = () => answerRequest(r.id, files.length ? { ...body, attachments: files } : body);
    // On the home card the next card comes up at once; the server can take a second (it wakes the agent).
    if (onAnswered) {
      onAnswered(`Answered “${said}”`);
      return send().then(
        () => draft.clear(),
        (err) => onAnswered(`Not sent: ${err.message}. The request is still open.`),
      );
    }
    if (await run(send)) draft.clear();
  };
  const wants = !!wantsWhat(r);
  // A request's inline action (Approve, Update now…): its own button leads, or the option it rides on is the main one.
  const act = actOf(r);
  const recommended = act?.option ? r.options.findIndex((o) => o.label === act.option) : act?.button ? -2 : r.payload.recommendation ? r.options.findIndex((o) => r.payload.recommendation!.toLowerCase().startsWith(o.label.toLowerCase())) : -1;
  const btn = (label: string, cls: string, body: { choice?: string; text?: string; perform?: boolean }) => (
    <button key={label} className={`btn ${cls}`} disabled={hold} onClick={() => answer(body, label)}>
      {label}
    </button>
  );
  const stacked = r.options.length <= 3;
  return (
    <div className={`req-answers ${compact ? 'compact' : ''} ${r.options.length > 4 ? 'many' : ''}`}>
      {act?.button && btn(act.button, 'primary wide', { perform: true })}
      {r.kind === 'permission' && (
        <>
          {btn('Allow once', 'primary wide', { choice: 'Allow' })}
          {r.payload.canAlways && btn('Always allow', '', { choice: 'Always allow' })}
          {btn('Deny', r.payload.canAlways ? 'danger' : 'danger wide', { choice: 'Deny' })}
        </>
      )}
      {r.kind === 'agent_error' &&
        errorChoices(r).map((c, i) =>
          c === 'Close the agent' ? (
            <button key={c} className="btn quiet" disabled={hold} onClick={() => confirm(`Close ${r.agent_name ?? 'this agent'}? Its history stays.`) && answer({ choice: c }, c)}>
              {c}
            </button>
          ) : (
            btn(c, i === 0 ? 'primary wide' : appliesToAll(c) ? 'wide' : '', { choice: c, ...(appliesToAll(c) && all && (r.payload.limit_peers ?? 0) > 1 ? { all: true } : {}) })
          ),
        )}
      {r.kind === 'agent_error' && (
        <div className="wide">
          <LimitAll r={r} all={all} setAll={setAll} />
        </div>
      )}
      {r.kind === 'structure' && (
        <>
          {btn('Approve', 'primary wide', { choice: 'Approve' })}
          {btn('Deny', openHref ? 'danger' : 'danger wide', { choice: 'Deny' })}
          {openHref && (
            <a className="btn quiet" href={openHref}>
              Details
            </a>
          )}
        </>
      )}
      {r.kind === 'action' && (
        <>
          {btn(files.length ? `Done, send ${files.length > 1 ? `${files.length} files` : 'file'}` : 'Done', act ? '' : 'primary wide', { choice: 'Done' })}
          {btn(ACTION_CHOICES[1], '', { choice: ACTION_CHOICES[1] })}
        </>
      )}
      {r.kind === 'question' && (
        <>
          {wants && !files.length && (
            <AttachButton draft={draft} className="btn primary wide" label="Attach photos or files">
              <Icon name="clip" size={16} /> Attach {wantsWhat(r)}
            </AttachButton>
          )}
          {files.length > 0 && btn(`Send ${files.length > 1 ? `${files.length} files` : 'file'}`, 'primary wide', {})}
          {r.options.map((o, i) => btn(o.label, `${!wants && !files.length && (recommended !== -1 ? i === recommended : i === 0) ? 'primary' : ''} ${stacked ? 'wide' : ''}`, { choice: o.label }))}
        </>
      )}
      {question && draft.items.length > 0 && (
        <div className="wide">
          <AttachTray items={draft.items} onRemove={draft.drop} />
        </div>
      )}
      {question &&
        (other || (r.kind === 'question' && !r.options.length && !wants) ? (
          <div className="req-other wide">
            <textarea rows={2} value={text} onChange={(e) => setText(e.target.value)} placeholder={r.kind === 'action' ? 'Add a note' : 'Your answer'} aria-label="Your answer" />
            <div className="req-other-row">
              <AttachButton draft={draft} className="icon-btn" label="Attach photos or files" />
              <button className="btn primary" disabled={hold || (!text.trim() && !files.length)} onClick={() => answer({ text: text.trim() }, text.trim().slice(0, 40) || 'files')}>
                <Icon name="send" size={16} /> Send
              </button>
            </div>
          </div>
        ) : (
          <button className={`btn quiet ${r.kind === 'action' ? '' : 'wide'}`} onClick={() => setOther(true)}>
            {r.kind === 'action' ? 'Add a note…' : 'Other answer…'}
          </button>
        ))}
      {error && <p className="error-text small wide">{error}</p>}
    </div>
  );
}

/** A new project: nothing to show yet; the first thing is to tell the director what it is for. */
function StartCard() {
  return (
    <article className="card clear3 start3">
      <h2 className="clear3-title">What do you want from this project?</h2>
      <p className="muted">Tell the director the outcome you are after, any constraints, and what done looks like. It writes the Spec, builds the team and reports back.</p>
      <button className="btn primary big3" onClick={() => openChat({ kind: 'general' })}>
        <Icon name="discuss" size={20} /> Chat with the director
      </button>
    </article>
  );
}

