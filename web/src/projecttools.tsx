import { useEffect, useState } from 'react';
import { api, useLive } from './api';
import type { ProjectState, ProjectToolDetail, ProjectToolRow, ToolRun } from './api';
import { Empty, Icon, Markdown, ago, useAction } from './ui';
import { PreviewThumb, hasThumb } from './preview';

/**
 * A project's Tools (server/projecttools.ts): what the project built for repeated use, as cards (not the Toolbox,
 * which is Helm-wide). The page lists them with their last run; a card opens to how it runs, its runs and history, and
 * is run with an optional topic (a command tool: Helm runs its command itself and posts the output as a preview, the
 * card showing the run's progress and its latest preview; a guided one: a Scheduled Routine task whose builder posts
 * the result), edited or removed. A [[tool_…]] reference opens #/p/<id>/tools/<tool id>, the card expanded.
 */

const ACTIVE = ['starting', 'queued', 'running'];
const STATUS: Record<string, string> = { starting: 'Starting', queued: 'Queued', running: 'Running', failed: 'Failed', cancelled: 'Cancelled' };

/** A command run's state: Running with the job's bar and step, Starting, Queued (each with Cancel), Failed or Cancelled. */
function RunState({ r, cancel = true }: { r: ToolRun; cancel?: boolean }) {
  const { busy, run } = useAction();
  if (r.kind !== 'command' || r.status === 'done' || !r.status) return null;
  const j = r.job;
  const total = j?.progress_total ?? 0;
  const n = j?.progress_n ?? 0;
  const pct = total ? Math.round((n / total) * 100) : null;
  return (
    <span className={`ptool-state ${r.status}`}>
      <strong>{STATUS[r.status] ?? r.status}</strong>
      {r.status === 'failed' && r.error && <span className="ptool-err"> {r.error.split('\n')[0]}</span>}
      {total > 0 && r.status === 'running' && <span className="muted"> {`${n}/${total}${j?.step ? ` ${j.step}` : ''}`}</span>}
      {ACTIVE.includes(r.status) && (
        <span className={`job-bar ptool-bar ${pct == null ? 'indeterminate' : ''}`} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct ?? undefined}>
          <span style={{ width: `${pct ?? 30}%` }} />
        </span>
      )}
      {cancel && ACTIVE.includes(r.status) && (
        <button className="btn small quiet ptool-cancel" disabled={busy} onClick={() => run(() => api(`/api/tool-runs/${r.id}/cancel`, { body: {} }))}>
          Cancel
        </button>
      )}
    </span>
  );
}

/** The last run in one line: when, its topic, and its preview (or its task while there is none, or its state). */
function LastRun({ r }: { r: ToolRun }) {
  const ref = r.preview ? r.preview.id : r.kind === 'task' ? r.task_id : '';
  return (
    <span className="ptool-last small muted">
      {r.kind === 'command' && ACTIVE.includes(r.status) ? <RunState r={r} cancel={false} /> : <>Ran {ago(r.at)}</>}
      {r.topic && <> · {r.topic}</>}
      {(r.status === 'failed' || r.status === 'cancelled') && <> · {r.status}</>}
      {ref && (
        <>
          {' · '}
          <Markdown text={`[[${ref}]]`} className="ptool-ref" />
        </>
      )}
    </span>
  );
}

/** Run with an optional topic. A command tool shows its command first; its run then shows on the card. */
function RunBox({ t, onDone, onRan }: { t: ProjectToolRow; onDone: () => void; onRan: () => void }) {
  const [topic, setTopic] = useState('');
  const [filed, setFiled] = useState<{ task_id: string; state: string } | null>(null);
  const { busy, error, run } = useAction();
  if (filed)
    return (
      <div className="ptool-run card">
        <p className="small">
          {filed.state === 'waiting' ? 'Added as Waiting (the project is not running): ' : 'Scheduled: '}
          <Markdown text={`[[${filed.task_id}]]`} className="ptool-ref" />. Its builder posts the result here.
        </p>
        <div className="row">
          <button className="btn small quiet" onClick={onDone}>
            Close
          </button>
        </div>
      </div>
    );
  const go = () =>
    run(async () => {
      const r = await api<{ task_id?: string; state?: string; run_id?: number }>(`/api/tools/${t.id}/run`, { body: { topic } });
      if (r.task_id) return setFiled({ task_id: r.task_id, state: r.state ?? '' });
      onRan();
      onDone();
    });
  return (
    <div className="ptool-run card form">
      {t.kind === 'command' && (
        <div className="ptool-how">
          <span className="small muted">
            Runs{t.host ? ` on ${t.host}` : ''}{t.folder ? ` in ${t.folder}` : ''}, the topic as $HELM_TOPIC:
          </span>
          <pre className="ptool-cmd">{t.command}</pre>
        </div>
      )}
      <label>
        Run {t.name} on
        <input value={topic} onChange={(e) => setTopic(e.target.value)} maxLength={300} placeholder="Topic (optional)" autoFocus onKeyDown={(e) => e.key === 'Enter' && !busy && go()} />
      </label>
      <div className="row">
        <button className="btn small primary" disabled={busy} onClick={go}>
          <Icon name="play" size={14} /> Run
        </button>
        <button className="btn small quiet" onClick={onDone}>
          Cancel
        </button>
      </div>
      {error && <p className="error-text">{error}</p>}
    </div>
  );
}

/** A stored duration as text (server/projecttools.ts durationText): "about" is not repeated. */
function durationText(d: string): string {
  const s = d.trim();
  return /^(about\b|around\b|roughly\b|~)/i.test(s) ? s : `about ${s}`;
}

/** How it runs: the command with its folder, host and duration, or the steps. */
function How({ t }: { t: ProjectToolRow }) {
  const meta = [t.folder && `in ${t.folder}`, t.host && `on ${t.host}`, t.duration && durationText(t.duration)].filter(Boolean).join(' · ');
  return (
    <div className="ptool-how">
      {t.kind === 'command' ? <pre className="ptool-cmd">{t.command}</pre> : <Markdown text={t.steps} className="ptool-steps" />}
      {meta && <p className="small muted">{meta}</p>}
    </div>
  );
}

function ToolRow({ t, open, onToggle, onOpen }: { t: ProjectToolRow; open: boolean; onToggle: () => void; onOpen: () => void }) {
  const [mode, setMode] = useState<'view' | 'edit' | 'run'>('view');
  const { data } = useLive<{ tool: ProjectToolDetail }>(open ? `/api/tools/${t.id}` : null, (m) => m.type === 'project' && m.projectId === t.project_id);
  const { busy, error, run } = useAction();
  const d = data?.tool;
  if (mode === 'edit') return <li id={`tool-${t.id}`} className="ptool-row editing"><ToolEditor pid={t.project_id} tool={t} onDone={() => setMode('view')} /></li>;
  return (
    <li id={`tool-${t.id}`} className={`ptool-row ${open ? 'open' : ''}`}>
      <div className="ptool-head">
        <button className="ptool-title" aria-expanded={open} onClick={onToggle}>
          <strong>{t.name}</strong>
          <span className="ptool-when small">{t.when_to_use}</span>
          {t.last_run && !open && <LastRun r={t.last_run} />}
        </button>
        {mode !== 'run' && (
          <button className="btn small ptool-runbtn" onClick={() => setMode('run')} aria-label={`Run ${t.name}`}>
            <Icon name="play" size={14} /> Run
          </button>
        )}
      </div>
      {mode === 'run' && <RunBox t={t} onDone={() => setMode('view')} onRan={onOpen} />}
      {open && (
        <div className="ptool-card">
          <p>{t.purpose}</p>
          <How t={t} />
          {t.produces && (
            <p className="small">
              <span className="muted">Produces </span>
              {t.produces}
            </p>
          )}
          {t.kind === 'command' && t.outputs && (
            <p className="small">
              <span className="muted">Posts </span>
              <span className="mono">{t.outputs.split('\n').join(', ')}</span>
            </p>
          )}
          {d?.last_preview && (
            <div className="ptool-preview">
              {hasThumb(d.last_preview) && (
                <div className="ptool-thumb">
                  <PreviewThumb p={d.last_preview} />
                </div>
              )}
              <Markdown text={`[[${d.last_preview.id}]]`} className="ptool-ref small" />
            </div>
          )}
          {d?.built_by && (
            <p className="small">
              <span className="muted">Built by </span>
              <Markdown text={`[[${d.built_by.id}]]`} className="ptool-ref" />
            </p>
          )}
          {d && d.runs.length > 0 && (
            <>
              <h3 className="ptool-sub">Runs</h3>
              <ul className="ptool-runs small">
                {d.runs.slice(0, 5).map((r) => (
                  <li key={r.id} className="ptool-runrow">
                    {r.kind === 'task' ? <Markdown text={`[[${r.task_id}]]`} className="ptool-ref" /> : !r.preview && <span>{r.topic || 'Run'}</span>}
                    <RunState r={r} />
                    {r.preview && (
                      <>
                        {r.kind === 'task' ? ' → ' : ''}
                        <Markdown text={`[[${r.preview.id}]]`} className="ptool-ref" />
                      </>
                    )}
                    <span className="muted">
                      {' '}
                      · {r.who} · {ago(r.at)}
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
          {d && d.history.length > 0 && (
            <ul className="ptool-history small muted">
              {d.history.filter((h) => h.action !== 'ran').slice(0, 4).map((h, i) => (
                <li key={i}>
                  {h.who} {h.action}
                  {h.action === 'changed' && h.detail ? `: ${h.detail}` : ''} · {ago(h.ts)}
                </li>
              ))}
            </ul>
          )}
          <div className="ptool-actions">
            <button className="btn small quiet" onClick={() => setMode('edit')}>
              Edit
            </button>
            <button className="btn small quiet danger" disabled={busy} onClick={() => confirm(`Remove the tool "${t.name}"?`) && run(() => api(`/api/tools/${t.id}`, { method: 'DELETE' }))}>
              Remove
            </button>
          </div>
          {error && <p className="error-text">{error}</p>}
        </div>
      )}
    </li>
  );
}

function ToolEditor({ pid, tool, onDone }: { pid: string; tool?: ProjectToolRow; onDone: () => void }) {
  const [f, setF] = useState({
    name: tool?.name ?? '', purpose: tool?.purpose ?? '', when_to_use: tool?.when_to_use ?? '', kind: tool?.kind ?? 'command',
    command: tool?.command ?? '', folder: tool?.folder ?? '', outputs: tool?.outputs ?? '', host: tool?.host ?? '', duration: tool?.duration ?? '', steps: tool?.steps ?? '', produces: tool?.produces ?? '',
  });
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const { busy, error, run } = useAction();
  const save = async () => {
    if (await run(() => (tool ? api(`/api/tools/${tool.id}`, { method: 'PATCH', body: f }) : api(`/api/projects/${pid}/tools`, { body: f })))) onDone();
  };
  const ready = f.name.trim() && f.purpose.trim() && f.when_to_use.trim() && (f.kind === 'command' ? f.command.trim() : f.steps.trim());
  return (
    <div className="card form ptool-editor">
      <label>
        Name
        <input value={f.name} onChange={set('name')} maxLength={60} autoFocus={!tool} />
      </label>
      <label>
        What it is for
        <textarea rows={2} value={f.purpose} onChange={set('purpose')} maxLength={400} />
      </label>
      <label>
        When to use it
        <input value={f.when_to_use} onChange={set('when_to_use')} maxLength={200} placeholder="One line" />
      </label>
      <div className="ptool-kind" role="radiogroup" aria-label="How it runs">
        {(['command', 'guided'] as const).map((k) => (
          <button key={k} role="radio" aria-checked={f.kind === k} className={`btn small ${f.kind === k ? 'primary' : 'quiet'}`} onClick={() => setF({ ...f, kind: k })}>
            {k === 'command' ? 'A command' : 'Steps for an agent'}
          </button>
        ))}
      </div>
      {f.kind === 'command' ? (
        <label>
          Command
          <textarea rows={2} className="mono" value={f.command} onChange={set('command')} maxLength={2000} />
        </label>
      ) : (
        <label>
          Steps
          <textarea rows={4} value={f.steps} onChange={set('steps')} maxLength={3000} placeholder="- One step per line" />
        </label>
      )}
      <div className="ptool-editor-row">
        {f.kind === 'command' && (
          <label>
            Folder
            <input value={f.folder} onChange={set('folder')} maxLength={200} />
          </label>
        )}
        <label>
          Host
          <input value={f.host} onChange={set('host')} maxLength={200} placeholder="This machine" />
        </label>
        <label>
          Takes
          <input value={f.duration} onChange={set('duration')} maxLength={200} placeholder="e.g. 2 min" />
        </label>
      </div>
      {f.kind === 'command' && (
        <label>
          Output files
          <textarea rows={2} className="mono" value={f.outputs} onChange={set('outputs')} maxLength={2000} placeholder="One per line, in its folder, e.g. out/chart.png" />
        </label>
      )}
      <label>
        Produces
        <input value={f.produces} onChange={set('produces')} maxLength={200} placeholder="e.g. a chart, posted as a preview" />
      </label>
      <div className="row">
        <button className="btn small primary" disabled={busy || !ready} onClick={save}>
          {tool ? 'Save' : 'Add tool'}
        </button>
        <button className="btn small quiet" onClick={onDone}>
          Cancel
        </button>
      </div>
      {error && <p className="error-text">{error}</p>}
    </div>
  );
}

/** The Tools page (#/p/<id>/tools[/<tool id>]): the tool named in the route opens expanded. */
export function ToolsPage({ s, focus }: { s: ProjectState; focus?: string }) {
  const pid = s.project.id;
  const { data, error } = useLive<{ tools: ProjectToolRow[] }>(`/api/projects/${pid}/tools`, (m) => m.type === 'project' && m.projectId === pid);
  const [open, setOpen] = useState<string | null>(focus ?? null);
  const [adding, setAdding] = useState(false);
  useEffect(() => {
    if (!focus) return;
    setOpen(focus);
    requestAnimationFrame(() => document.getElementById(`tool-${focus}`)?.scrollIntoView({ block: 'center' }));
  }, [focus, !!data]);
  if (error && !data) return <Empty title="Could not load the tools">{error}</Empty>;
  if (!data) return <div className="loading">Loading…</div>;
  const tools = data.tools;
  return (
    <section className="ptools-page">
      <div className="ptools-head">
        <h1 className="page-title">Tools</h1>
        {!adding && (
          <button className="btn small" onClick={() => setAdding(true)}>
            <Icon name="plus" size={16} /> Add
          </button>
        )}
      </div>
      {adding && <ToolEditor pid={pid} onDone={() => setAdding(false)} />}
      {!tools.length && !adding ? (
        <Empty title="No tools yet">What this project builds for repeated use shows here, ready to run. The director adds them as they come up; you can add one too.</Empty>
      ) : (
        <ul className="ptool-list">
          {tools.map((t) => (
            <ToolRow key={t.id} t={t} open={open === t.id} onToggle={() => setOpen(open === t.id ? null : t.id)} onOpen={() => setOpen(t.id)} />
          ))}
        </ul>
      )}
    </section>
  );
}
