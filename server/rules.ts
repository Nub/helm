import { all, get } from './db.ts';
import type { Row } from './db.ts';
import { changedFiles, globToRegExp } from './tilescope.ts';
import { ranCheck, taskCommands } from './gates.ts';
import { needText, pathRuleFor, refuse, rules } from './rulestore.ts';
import type { Rule } from './rulestore.ts';

/**
 * Project rules at complete_task (the store and the edit and command checks are rulestore.ts): the task's diff (every
 * worktree its agents registered, committed and not, so shell edits count) may not touch a path rule's files, and when
 * it touches a finish rule's paths the rule's requirement must be met on the task. Each refusal is counted.
 */

/** Whether a finish rule's requirement is met on the task. */
export function needMet(t: Row, r: Rule, callerId: string): boolean {
  if (r.needs === 'preview') return !!get(`SELECT 1 AS x FROM previews WHERE task_id = ?${r.need ? ' AND kind = ?' : ''} LIMIT 1`, t.id, ...(r.need ? [r.need] : []));
  if (r.needs === 'command') return taskCommands(t, callerId).some((c) => ranCheck(c, r.need));
  if (r.needs === 'tile') {
    const tiles = all('SELECT id FROM tiles WHERE project_id = ? AND (id = ? OR lower(title) = lower(?))', t.project_id, r.need, r.need).map((x) => x.id as string);
    return tiles.some((id) => get('SELECT 1 AS x FROM tile_history WHERE tile_id = ? AND task_id = ? LIMIT 1', id, t.id));
  }
  return true;
}

/** Why the task may not finish under the project's rules (one message), or null. `files`: its changed files (tests). */
export async function finishRulesGate(t: Row, callerId: string, files?: string[]): Promise<string | null> {
  const rs = rules(t.project_id).filter((r) => r.kind === 'path' || r.kind === 'finish');
  if (!rs.length) return null;
  const changed = files ?? (await changedFiles(t)).files;
  if (!changed.length) return null;
  const out: string[] = [];
  const guarded = new Map<string, string[]>();
  for (const f of changed) {
    const r = pathRuleFor(t.project_id, f);
    if (r) guarded.set(r.name, [...(guarded.get(r.name) ?? []), f]);
  }
  for (const r of rs) {
    if (r.kind === 'path') {
      const hit = guarded.get(r.name);
      if (hit) out.push(refuse(t.project_id, r, `the task changes ${hit.slice(0, 5).join(', ')}${hit.length > 5 ? ` and ${hit.length - 5} more` : ''}, which may not be changed (revert them)`));
      continue;
    }
    const res = r.paths.map(globToRegExp);
    const hit = changed.filter((f) => res.some((re) => re.test(f)));
    if (hit.length && !needMet(t, r, callerId)) out.push(refuse(t.project_id, r, `the task changes ${hit.slice(0, 3).join(', ')}${hit.length > 3 ? ` and ${hit.length - 3} more` : ''}, so it needs ${needText(r)} first`));
  }
  if (!out.length) return null;
  return `Not completed yet.\n${out.map((x, i) => `${i + 1}. ${x}`).join('\n')}`;
}
