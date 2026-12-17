import { getSetting } from './settings.ts';

/**
 * Short output, as guidance only. What agents write for someone else to read (a worker's final report, a review
 * request, a question to its manager, the director's replies and thread posts) should lead with the outcome and stay
 * short; the prompt says so (structure.ts) when the per-project setting "Short replies" (settings.ts, key brevity) is
 * on. Nothing is measured, refused or sent back for a rewrite. Hard caps on short fields (CAPS below) protect the UI.
 */

export const shortOn = (projectId: string) => getSetting(projectId, 'brevity');

/** The rule, in the words agents are given. */
export const RULE =
  'Say only the outcome, the evidence that matters, what you did not check and what you need. Do not add detail in case it is wanted: the reader will ask.';
/** The shape of a report, review request or question. */
export const SHAPE =
  'Lead with the outcome in one or two sentences, then a few short bullets at most: no file-by-file lists, test inventories, measurement tables or lists of what you removed unless asked.';

/**
 * Cut `text` to at most `max` characters at a clean place: the last sentence end in the second half, else the last
 * word break (with an ellipsis). Returns the text and whether it was cut.
 */
export function cutClean(text: string, max: number): { text: string; cut: boolean } {
  const t = text.trim();
  if (t.length <= max) return { text: t, cut: false };
  const head = t.slice(0, max);
  let end = -1;
  for (const m of head.matchAll(/[.!?](?=\s|$)/g)) if (m.index! + 1 <= max) end = m.index! + 1;
  if (end >= max * 0.5) return { text: head.slice(0, end), cut: true };
  const room = t.slice(0, max - 1);
  const space = room.search(/\s\S*$/);
  return { text: `${(space > max * 0.5 ? room.slice(0, space) : room).replace(/[\s,;:–—-]+$/, '')}…`, cut: true };
}

/** The tool-result sentence telling an agent its text was cut. */
export const cutNote = (what: string, max: number) => ` Your ${what} was over ${max} characters and was cut at a sentence end; keep it shorter.`;

/** Server-side caps on short fields agents write; text over them is cut at a sentence end (cutClean) and the agent told. */
export const CAPS = { summary: 600, journalTitle: 140, journalBody: 1200, notification: 160 };
export const summaryCut = (s: string) => cutClean(s, CAPS.summary).text;
