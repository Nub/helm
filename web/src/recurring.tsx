import { api, useLive } from './api';
import { useAction } from './ui';
import { dateOnly } from './time';

/**
 * Work's Recurring list (server/recurring.ts): tasks Helm files again on a schedule. One line each: the title, its
 * schedule and next date, and Pause / Remove. Shown only when the project has any; the director sets them.
 */
type Recurring = { id: string; title: string; schedule: string; next_at: number; state: 'active' | 'paused'; tier: string; last_task: { id: string; state: string } | null };

export function RecurringList({ pid }: { pid: string }) {
  const { data, reload } = useLive<{ recurring: Recurring[] }>(`/api/projects/${pid}/recurring`, (m) => m.type === 'project' && m.projectId === pid);
  const act = useAction();
  if (!data?.recurring.length) return null;
  const set = (id: string, body: Record<string, unknown>) => act.run(async () => (await api(`/api/projects/${pid}/recurring/${id}`, { body }), reload()));
  return (
    <section className="recurring">
      <h2 className="recurring-head">Recurring</h2>
      <ul className="recurring-list">
        {data.recurring.map((r) => (
          <li key={r.id} className={`recurring-row ${r.state === 'paused' ? 'paused' : ''}`}>
            <div className="grow">
              <div className="one-line">{r.title}</div>
              <span className="muted small">
                {r.schedule} · {r.state === 'paused' ? 'Paused' : `next ${dateOnly(r.next_at)}`}
              </span>
            </div>
            <button className="btn small" disabled={act.busy} onClick={() => set(r.id, { state: r.state === 'paused' ? 'active' : 'paused' })}>
              {r.state === 'paused' ? 'Resume' : 'Pause'}
            </button>
            <button className="btn small ghost" disabled={act.busy} onClick={() => confirm(`Stop repeating "${r.title}"? Copies already filed stay.`) && set(r.id, { remove: true })}>
              Remove
            </button>
          </li>
        ))}
      </ul>
      {act.error && <p className="error-text">{act.error}</p>}
    </section>
  );
}
