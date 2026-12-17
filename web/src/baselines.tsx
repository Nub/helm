import { useState } from 'react';
import { api, useLive } from './api';
import type { ProjectState } from './api';
import { PreviewTile } from './preview';
import { Empty, Tag, openPreview, useAction } from './ui';
import { shortWhen } from './time';

/**
 * Setup › Baselines (server/baselinestore.ts baselinesView): each recipe the director declared with set_baseline, its
 * latest stored result per commit and that result's previews. The user edits or removes a recipe here.
 */
type Metric = { name: string; median: number; min: number; max: number; n: number; unit: string };
type BaselineRun = {
  id: string;
  commit: string;
  status: 'preparing' | 'queued' | 'running' | 'done' | 'failed';
  error: string | null;
  gpu: string;
  driver: string;
  started_at: number;
  finished_at: number | null;
  stale: string | null;
  metrics: Metric[] | null;
  images: number | null;
  previews: string[];
  tasks: string[];
};
type Baseline = { name: string; kind: 'perf' | 'render'; command: string; host: string; folder: string; runs: number; pattern: string; files: string[]; settings: string; host_name: string; runs_list: BaselineRun[] };
type Data = { baselines: Baseline[]; max: number; max_runs: number; hosts: string[] };

const num = (n: number) => String(Number(n.toPrecision(4)));
const metricLine = (m: Metric) => `${m.name} ${num(m.median)}${m.unit ? ` ${m.unit}` : ''}`;

export function BaselinesSetup({ s }: { s: ProjectState }) {
  const pid = s.project.id;
  const path = `/api/projects/${pid}/baselines`;
  const { data, error, reload } = useLive<Data>(path, (m) => m.type === 'project' && m.projectId === pid);
  return (
    <>
      <h2>Baselines</h2>
      <p className="small muted">Expensive runs on main, measured once per commit and reused by every task. The director declares them.</p>
      {error && <p className="error-text">{String(error)}</p>}
      {data && !data.baselines.length && <Empty title="No baselines">The director declares one when builders keep re-running the same perf run or render test.</Empty>}
      {data?.baselines.map((b) => <BaselineCard key={b.name} b={b} s={s} data={data} onSaved={reload} />)}
      {data && data.baselines.length > 0 && <p className="small muted">{data.baselines.length} of at most {data.max}.</p>}
    </>
  );
}

function BaselineCard({ b, s, data, onSaved }: { b: Baseline; s: ProjectState; data: Data; onSaved: () => Promise<unknown> }) {
  const pid = s.project.id;
  const [editing, setEditing] = useState(false);
  const { busy, error, run } = useAction();
  const latest = b.runs_list.find((r) => r.status === 'done');
  const remove = () =>
    confirm(`Remove the baseline "${b.name}" and its stored results?`) &&
    run(async () => {
      await api(`/api/projects/${pid}/baselines/${encodeURIComponent(b.name)}`, { method: 'DELETE' });
      await onSaved();
    });
  return (
    <section className="card baseline" aria-label={`Baseline ${b.name}`}>
      <div className="row wrap baseline-head">
        <strong className="grow">{b.name}</strong>
        <Tag tone="tone-accent plain">{b.kind}</Tag>
        <span className="muted small">
          {b.host_name} · {b.runs} run{b.runs === 1 ? '' : 's'}
        </span>
      </div>
      {!editing && <code className="baseline-cmd one-line">{b.command}</code>}
      {editing ? (
        <RecipeForm b={b} data={data} pid={pid} onDone={async (saved) => (setEditing(false), saved && (await onSaved()))} />
      ) : (
        <>
          {b.runs_list.length ? (
            <ul className="baseline-runs">
              {b.runs_list.map((r) => (
                <li key={r.id} className="row wrap">
                  <code>{r.commit.slice(0, 7)}</code>
                  <span className="grow small">
                    {r.status === 'done' ? (r.metrics ? r.metrics.slice(0, 3).map(metricLine).join(' · ') : `${r.images ?? 0} image${r.images === 1 ? '' : 's'}`) : r.status === 'failed' ? <span className="muted">{(r.error ?? 'failed').split('\n')[0]}</span> : <span className="muted">{r.status}…</span>}
                  </span>
                  {r.stale && <Tag tone="tone-warning">stale</Tag>}
                  {r.status === 'failed' && <Tag tone="tone-critical">failed</Tag>}
                  <span className="muted small">{shortWhen(r.finished_at ?? r.started_at)}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="small muted">Not measured yet: the first get_baseline measures it.</p>
          )}
          {latest && latest.previews.length > 0 && (
            <div className="preview-strip">
              {latest.previews
                .map((id) => s.previews.find((p) => p.id === id))
                .filter((p) => !!p)
                .map((p) => (
                  <PreviewTile key={p.id} p={p} onOpen={() => openPreview(pid, p.id)} />
                ))}
            </div>
          )}
          <div className="row actions">
            <button type="button" className="btn small" disabled={busy} onClick={() => setEditing(true)}>
              Edit
            </button>
            <button type="button" className="btn small quiet" disabled={busy} onClick={() => void remove()}>
              Remove
            </button>
          </div>
          {error && <p className="error-text">{error}</p>}
        </>
      )}
    </section>
  );
}

function RecipeForm({ b, data, pid, onDone }: { b: Baseline; data: Data; pid: string; onDone: (saved: boolean) => void }) {
  const [f, setF] = useState({ command: b.command, host: b.host, folder: b.folder, runs: String(b.runs), pattern: b.pattern, files: b.files.join(', '), settings: b.settings });
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const { busy, error, run } = useAction();
  const save = () =>
    run(async () => {
      await api(`/api/projects/${pid}/baselines`, {
        method: 'PUT',
        body: { name: b.name, kind: b.kind, command: f.command, host: f.host, folder: f.folder, runs: Number(f.runs), settings: f.settings, ...(b.kind === 'perf' ? { pattern: f.pattern } : { files: f.files.split(',').map((x) => x.trim()).filter(Boolean) }) },
      });
      onDone(true);
    });
  const hosts = data.hosts.includes(b.host) || !b.host ? data.hosts : [b.host, ...data.hosts];
  return (
    <div className="form baseline-form">
      <label>
        Command
        <textarea rows={3} value={f.command} onChange={set('command')} spellCheck={false} />
      </label>
      <div className="row wrap baseline-form-pair">
        <label className="grow">
          Host
          <select value={f.host} onChange={set('host')}>
            <option value="">This machine</option>
            {hosts.map((h) => (
              <option key={h} value={h}>
                {h}
              </option>
            ))}
          </select>
        </label>
        <label>
          Runs
          <input type="number" inputMode="numeric" min={1} max={data.max_runs} value={f.runs} onChange={set('runs')} />
        </label>
      </div>
      <label>
        Folder
        <input value={f.folder} onChange={set('folder')} placeholder="the repository root" spellCheck={false} />
      </label>
      {b.kind === 'perf' ? (
        <label>
          Pattern
          <input value={f.pattern} onChange={set('pattern')} spellCheck={false} />
        </label>
      ) : (
        <label>
          Images from
          <input value={f.files} onChange={set('files')} placeholder="out" spellCheck={false} />
        </label>
      )}
      <label>
        Settings
        <input value={f.settings} onChange={set('settings')} placeholder="e.g. 1080p, ultra" />
      </label>
      {error && <p className="error-text">{error}</p>}
      <div className="row actions">
        <button type="button" className="btn small primary" disabled={busy} onClick={() => void save()}>
          Save
        </button>
        <button type="button" className="btn small quiet" disabled={busy} onClick={() => onDone(false)}>
          Cancel
        </button>
      </div>
    </div>
  );
}
