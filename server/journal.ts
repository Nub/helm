import { all, get } from './db.ts';
import type { Row } from './db.ts';

/**
 * Decisions change the Spec. A decision is recorded (log_journal kind decision, a discussion's conclusion, a finished
 * task's decisions) only once the Spec says it: the entry it concerns was changed or created in the same task or
 * discussion (doc_links relation 'changed', which set_doc, an applied edit card and an accepted proposed entry all
 * write), or an edit card for it is waiting on the user there. Otherwise the call says why the text already says it
 * (spec_already). The decision record stays as the entry's history.
 */

/** The shortest reason accepted for "the Spec already says it". */
export const ALREADY_MIN = 15;

export const SPEC_ALREADY_ARG = `Only when the Spec already says this decision word for word: one line on where (at least ${ALREADY_MIN} characters)`;

const ok = (why?: string) => !!why && why.trim().length >= ALREADY_MIN;

/** Whether the entry was changed (or created) in this task or discussion, or has an edit card waiting there. */
export function entryChangedIn(docId: string, taskId: string): boolean {
  return !!(
    get("SELECT 1 AS x FROM doc_links WHERE doc_id = ? AND task_id = ? AND relation = 'changed'", docId, taskId) ??
    get("SELECT 1 AS x FROM doc_proposals WHERE doc_id = ? AND discussion_id = ? AND status IN ('open', 'applied')", docId, taskId)
  );
}

/** Whether any entry was changed or created in this task or discussion (or has an edit card waiting there). */
export function specChangedIn(taskId: string): boolean {
  return !!(
    get("SELECT 1 AS x FROM doc_links WHERE task_id = ? AND relation = 'changed'", taskId) ??
    get("SELECT 1 AS x FROM doc_proposals WHERE discussion_id = ? AND status IN ('open', 'applied')", taskId) ??
    get("SELECT 1 AS x FROM spec_items WHERE discussion_id = ? AND kind = 'entry' AND status IN ('open', 'accepted')", taskId)
  );
}

const HOW = 'Update the entry first (set_doc with because, or propose_doc_edit for the user to apply), or make a new entry for something new; the decision then shows in its history.';

/** log_journal kind decision: null when it may be recorded, else why not. */
export function decisionError(task: Row | undefined, docId: string | undefined, already?: string): string | null {
  if (!docId) return `A decision changes the Spec: name the entry it changes with doc. ${HOW} Nothing was recorded.`;
  if (ok(already)) return null;
  if (!task) return `A decision is recorded with the task or discussion where the Spec entry was changed: name it with task (or pass spec_already). Nothing was recorded.`;
  if (entryChangedIn(docId, task.id)) return null;
  return `The entry ${docId} was not changed in [[${task.id}]]. ${HOW} If its text already says this, pass spec_already with where. Nothing was recorded.`;
}

/** A discussion's conclusion (proposed or written): null when the Spec changed in it or the call says why not. */
export function conclusionError(d: Row, already?: string): string | null {
  if (ok(already) || specChangedIn(d.id)) return null;
  return `No Spec entry changed in [[${d.id}]]. A conclusion that decides something updates the Spec first: propose_doc_edit for an entry it changes, set_doc for a new one. If nothing in the Spec changes (or it already says this), pass spec_already with why. Nothing was posted.`;
}

/** complete_task: the task's recorded decisions whose entry it did not change (and none said why). */
export function unbackedDecisions(taskId: string): Row[] {
  return all("SELECT id, title, doc_id, spec_note FROM journal WHERE task_id = ? AND kind = 'decision'", taskId).filter(
    (j) => !ok(j.spec_note) && !(j.doc_id && entryChangedIn(j.doc_id, taskId)),
  );
}

export function finishDecisionError(taskId: string, already?: string): string | null {
  if (ok(already)) return null;
  const gaps = unbackedDecisions(taskId);
  if (!gaps.length) return null;
  return `Not completed yet: ${gaps.length === 1 ? 'a decision' : `${gaps.length} decisions`} recorded on this task left the Spec unchanged (${gaps.map((g) => `"${g.title}"`).join(', ')}). Update the entries they concern, or pass spec_already with why the Spec already says them.`;
}
