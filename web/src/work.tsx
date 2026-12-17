import type { ProjectState } from './api';
import { needsResponse } from './needs';
import { RecurringList } from './recurring';
import { TasksSection } from './tasks';
import { Chips, go } from './ui';

/**
 * Work: the project's tasks, with a filter. The old Tasks page is a filter of it (its routes still land here); a
 * task's own page is unchanged. Discussions have their own page (discussions.tsx); Needs response still lists the
 * ones waiting on the user.
 */
export type WorkFilter = 'all' | 'needs';

export function workFilter(sub?: string): WorkFilter {
  return sub === 'needs' ? 'needs' : 'all';
}

export function WorkPage({ s, filter, recent = false }: { s: ProjectState; filter: WorkFilter; recent?: boolean }) {
  const pid = s.project.id;
  const discussions = s.discussions.filter((d) => d.kind !== 'task');
  const needs = [...s.tasks, ...discussions].filter(needsResponse).length;
  return (
    <section className="work-page">
      <h1 className="sr-only">Work</h1>
      <div className="work-filter">
        <Chips
          value={filter}
          onChange={(f) => go('p', pid, 'work', f)}
          options={[
            { id: 'all', label: 'All' },
            { id: 'needs', label: 'Needs response', count: needs },
          ]}
        />
      </div>
      {filter === 'all' && <TasksSection key={`t-${recent}`} s={s} page initialSort={recent ? 'updated' : 'queue'} embedded />}
      {filter === 'all' && <RecurringList pid={pid} />}
      {filter === 'needs' && <TasksSection key="needs" s={s} page initialSort="needs" embedded />}
    </section>
  );
}
