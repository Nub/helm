import { useState } from 'react';
import { api, useLive } from './api';
import type { ProjectState } from './api';
import { Empty, Tag, useAction } from './ui';
import { shortWhen } from './time';

/**
 * Setup › Rules (server/rulestore.ts): the project's own rules Helm enforces in code, each with its reason and how often
 * it refused something. The director declares them with set_rule; the user edits or removes them here.
 */
type Kind = 'command' | 'path' | 'finish' | 'gpu' | 'light';
type Rule = { name: string; kind: Kind; pattern: string; paths: string[]; needs: '' | 'preview' | 'command' | 'tile'; need: string; reason: string; message: string; refusals: number; last_refused_at: number | null };
type Mark = { id: string; agent_name: string | null; task_id: string | null; command: string; at: number; caught_at: number | null; caught_name: string | null };
type Data = { rules: Rule[]; max: number; marks?: Mark[] };

/** GPU queue patterns (gpu, light) are command globs that decide what is parked, not refusals. */
const queueKind = (k: Kind) => k === 'gpu' || k === 'light';
const KIND_LABEL: Record<Kind, string> = { command: 'command', path: 'path', finish: 'finish', gpu: 'GPU launch', light: 'never parked' };

const needText = (r: Rule) => (r.needs === 'preview' ? `a ${r.need ? `${r.need} ` : ''}preview` : r.needs === 'command' ? `a run of ${r.need}` : `the tile “${r.need}” refreshed`);
function what(r: Rule): string {
  if (r.kind === 'command') return `Commands matching ${r.pattern}`;
  if (r.kind === 'path') return `No changes to ${r.paths.join(', ')}`;
  if (r.kind === 'gpu') return `GPU lease up front: ${r.paths.join(', ')}`;
  if (r.kind === 'light') return `Never parked: ${r.paths.join(', ')}`;
  return `Changing ${r.paths.join(', ')} needs ${needText(r)}`;
}

export function RulesSetup({ s }: { s: ProjectState }) {
  const pid = s.project.id;
  const { data, error, reload } = useLive<Data>(`/api/projects/${pid}/rules`, (m) => m.type === 'project' && m.projectId === pid);
  const [adding, setAdding] = useState<Kind | null>(null);
  const blank = (kind: Kind): Rule => ({ name: '', kind, pattern: '', paths: [], needs: '', need: '', reason: '', message: '', refusals: 0, last_refused_at: null });
  const full = !!data && data.rules.length >= data.max;
  return (
    <>
      <h2>Rules</h2>
      <p className="small muted">What Helm refuses agents in this project, and which commands wait for the GPU. The director adds a refusal after a mistake repeats.</p>
      {error && <p className="error-text">{String(error)}</p>}
      {data && !data.rules.length && <Empty title="No rules">The director adds one when agents keep making the same mistake.</Empty>}
      {data?.rules.map((r) => <RuleCard key={r.name} r={r} pid={pid} onSaved={reload} />)}
      {data && data.rules.length > 0 && <p className="small muted">{data.rules.length} of at most {data.max}.</p>}
      {adding ? (
        <section className="card rule" aria-label="New GPU pattern">
          <RuleForm r={blank(adding)} pid={pid} isNew onDone={async (saved) => (setAdding(null), saved && (await reload()))} />
        </section>
      ) : (
        data && (
          <div className="row wrap actions">
            <button type="button" className="btn small" disabled={full} onClick={() => setAdding('light')}>
              Add never-parked pattern
            </button>
            <button type="button" className="btn small" disabled={full} onClick={() => setAdding('gpu')}>
              Add GPU launch pattern
            </button>
          </div>
        )
      )}
      {data?.marks && data.marks.length > 0 && <Marks marks={data.marks} />}
    </>
  );
}

/** Commands agents marked HELM_RESOURCE=none, and which of them turned out to use the GPU. */
function Marks({ marks }: { marks: Mark[] }) {
  const caught = marks.filter((m) => m.caught_at).length;
  return (
    <>
      <h3>No-GPU marks</h3>
      <p className="small muted">
        Commands agents marked HELM_RESOURCE=none to skip the GPU queue{caught ? `; ${caught} used the GPU anyway` : ''}.
      </p>
      <ul className="rule-marks">
        {marks.map((m) => (
          <li key={m.id} className={m.caught_at ? 'caught' : ''}>
            <code>{m.command.replace(/\s+/g, ' ').slice(0, 140)}</code>
            <span className="small muted">
              {m.agent_name ?? 'agent'} · {shortWhen(m.at)}
            </span>
            {m.caught_at && <span className="small error-text">Used the GPU: {m.caught_name}</span>}
          </li>
        ))}
      </ul>
    </>
  );
}

function RuleCard({ r, pid, onSaved }: { r: Rule; pid: string; onSaved: () => Promise<unknown> }) {
  const [editing, setEditing] = useState(false);
  const { busy, error, run } = useAction();
  const remove = () =>
    confirm(`Remove the rule "${r.name}"?`) &&
    run(async () => {
      await api(`/api/projects/${pid}/rules/${encodeURIComponent(r.name)}`, { method: 'DELETE' });
      await onSaved();
    });
  return (
    <section className="card rule" aria-label={`Rule ${r.name}`}>
      <div className="row wrap rule-head">
        <strong className="grow">{r.name}</strong>
        <Tag tone="tone-accent plain">{KIND_LABEL[r.kind] ?? r.kind}</Tag>
      </div>
      {editing ? (
        <RuleForm r={r} pid={pid} onDone={async (saved) => (setEditing(false), saved && (await onSaved()))} />
      ) : (
        <>
          <code className="rule-what">{what(r)}</code>
          <p className="small">{r.reason}</p>
          {r.message && <p className="small muted">Agents are told: {r.message}</p>}
          <p className="small muted">
            {r.refusals
              ? `${queueKind(r.kind) ? 'Applied' : 'Refused'} ${r.refusals}×${r.last_refused_at ? `, last ${shortWhen(r.last_refused_at)}` : ''}`
              : queueKind(r.kind)
                ? 'Not applied yet'
                : 'Never refused yet'}
          </p>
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

function RuleForm({ r, pid, onDone, isNew }: { r: Rule; pid: string; onDone: (saved: boolean) => void; isNew?: boolean }) {
  const [f, setF] = useState({ name: r.name, pattern: r.pattern, paths: r.paths.join(', '), needs: r.needs || 'preview', need: r.need, reason: r.reason, message: r.message });
  const queue = queueKind(r.kind);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const { busy, error, run } = useAction();
  const save = () =>
    run(async () => {
      const paths = f.paths.split(',').map((x) => x.trim()).filter(Boolean);
      await api(`/api/projects/${pid}/rules`, {
        method: 'PUT',
        body: { name: isNew ? f.name : r.name, kind: r.kind, reason: f.reason, message: f.message, ...(r.kind === 'command' ? { pattern: f.pattern } : { paths }), ...(r.kind === 'finish' ? { needs: f.needs, need: f.need } : {}) },
      });
      onDone(true);
    });
  return (
    <div className="form rule-form">
      {isNew && (
        <>
          <strong>{r.kind === 'gpu' ? 'GPU launch pattern' : 'Never-parked pattern'}</strong>
          <p className="small muted">
            {r.kind === 'gpu'
              ? 'Commands matching these take the GPU lease before they start.'
              : 'Commands matching these never wait for the GPU or the heavy-job slot. A GPU process from one is still caught.'}
          </p>
          <label>
            Name
            <input value={f.name} onChange={set('name')} placeholder={r.kind === 'gpu' ? 'bench-runs' : 'remote-scripts'} spellCheck={false} />
          </label>
        </>
      )}
      {r.kind === 'command' ? (
        <label>
          Pattern
          <input value={f.pattern} onChange={set('pattern')} spellCheck={false} />
        </label>
      ) : (
        <label>
          {queue ? 'Commands (globs: ** any, * any but /)' : 'Paths'}
          <input value={f.paths} onChange={set('paths')} placeholder={queue ? 'scripts/windows/**, ssh *' : 'package-lock.json, assets/**'} spellCheck={false} />
        </label>
      )}
      {r.kind === 'finish' && (
        <div className="row wrap rule-form-pair">
          <label>
            Needs
            <select value={f.needs} onChange={set('needs')}>
              <option value="preview">Preview</option>
              <option value="command">Command</option>
              <option value="tile">Tile</option>
            </select>
          </label>
          <label className="grow">
            {f.needs === 'preview' ? 'Kind (empty: any)' : f.needs === 'command' ? 'Command' : 'Tile'}
            <input value={f.need} onChange={set('need')} spellCheck={false} />
          </label>
        </div>
      )}
      <label>
        Reason
        <input value={f.reason} onChange={set('reason')} placeholder={queue ? (r.kind === 'gpu' ? 'they render on the GPU' : 'they only drive another host over ssh') : undefined} />
      </label>
      {!queue && (
        <label>
          Message to agents
          <textarea rows={2} value={f.message} onChange={set('message')} />
        </label>
      )}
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
