import { all, get, now, run } from './db.ts';

/**
 * What a task taught us (Spec "Task discoveries"): the findings and dead ends its agents record with note_discovery
 * (table task_discoveries, db.ts), the knowledge notes its agents added or changed, and its decision journal entries,
 * gathered into one list for the task page's Discoveries section, newest first. Indexed for find with the task
 * (searchschema.ts, source `disc`).
 */

export const DISCOVERY_KINDS = ['finding', 'dead_end'] as const;
export type DiscoveryKind = (typeof DISCOVERY_KINDS)[number];
/** One line on the task page: the text is cut there, so the tool asks for a sentence or two. */
export const DISCOVERY_MAX = 300;
export const LINK_MAX = 300;

export type Discovery = {
  key: string;
  kind: DiscoveryKind | 'decision' | 'knowledge';
  text: string;
  /** A URL, a file path, or a Helm reference ([[id]]); a knowledge note links to the Knowledge page. */
  link: string;
  ts: number;
  name: string;
};

export function addDiscovery(taskId: string, agentId: string | null, kind: DiscoveryKind, text: string, link = ''): number {
  const r = run(
    'INSERT INTO task_discoveries (task_id, agent_id, kind, text, link, created_at) VALUES (?,?,?,?,?,?)',
    taskId, agentId, kind, text.replace(/\s+/g, ' ').trim(), link.trim(), now(),
  );
  return Number(r.lastInsertRowid);
}

/** The agents whose notes count as the task's: those on it now and its driver. */
const taskAgents = (taskId: string): string[] => {
  const t = get('SELECT driver_agent_id FROM tasks WHERE id = ?', taskId);
  const ids = all('SELECT id FROM agents WHERE task_id = ?', taskId).map((r) => r.id as string);
  if (t?.driver_agent_id && !ids.includes(t.driver_agent_id)) ids.push(t.driver_agent_id);
  return ids;
};

/** The task's discoveries, its agents' knowledge notes and its decisions, newest first. */
export function taskDiscoveries(taskId: string): Discovery[] {
  const out: Discovery[] = [];
  for (const d of all('SELECT d.*, a.name AS agent_name FROM task_discoveries d LEFT JOIN agents a ON a.id = d.agent_id WHERE d.task_id = ?', taskId))
    out.push({ key: `d${d.id}`, kind: d.kind, text: d.text, link: d.link ?? '', ts: d.created_at, name: d.agent_name ?? 'You' });
  const agents = taskAgents(taskId);
  if (agents.length) {
    const q = agents.map(() => '?').join(',');
    const notes = all(
      `SELECT n.*, coalesce(au.name, aa.name) AS agent_name FROM knowledge_notes n LEFT JOIN agents au ON au.id = n.updated_agent LEFT JOIN agents aa ON aa.id = n.added_agent
       WHERE n.added_agent IN (${q}) OR n.updated_agent IN (${q})`,
      ...agents, ...agents,
    );
    for (const n of notes) out.push({ key: `k${n.id}`, kind: 'knowledge', text: n.title, link: 'page:knowledge', ts: n.updated_at, name: n.agent_name ?? n.updated_by });
  }
  for (const j of all("SELECT j.*, a.name AS agent_name FROM journal j LEFT JOIN agents a ON a.id = j.agent_id WHERE j.task_id = ? AND j.kind = 'decision'", taskId))
    out.push({ key: `j${j.id}`, kind: 'decision', text: j.title, link: '', ts: j.ts, name: j.agent_name ?? 'You' });
  return out.sort((a, b) => b.ts - a.ts || b.key.localeCompare(a.key));
}

/** Whether the agent recorded anything it learned: a discovery or a knowledge note. */
export function recordedLearning(agentId: string, projectId: string): boolean {
  return !!(
    get('SELECT 1 AS x FROM task_discoveries WHERE agent_id = ? LIMIT 1', agentId) ||
    get('SELECT 1 AS x FROM knowledge_notes WHERE project_id = ? AND (added_agent = ? OR updated_agent = ?) LIMIT 1', projectId, agentId, agentId)
  );
}

export const kindLabel = (k: string) => (k === 'dead_end' ? 'Dead end' : k === 'finding' ? 'Finding' : k === 'decision' ? 'Decision' : 'Knowledge');

