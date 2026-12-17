// Cross-project messages that coordinate a host or shared resource (borrow, free, hand back, "your turn") are refused:
// machines are shared only through the queue (claim_host / release_host). Pure: hostCoordination(text, hostNames).

const RESOURCE = String.raw`gpus?|heavy[- ]slot|heavy[- ]job slot|build slot|lease`;
const VERB = String.raw`free(?:d|ing)?\s+(?:up|it|them)|free(?:d|ing)?\b(?=[^.!?\n]{0,40}\b(?:up|for you|for us|for me)\b)|releas(?:e|ed|es|ing)|(?:done|finished|through)\s+with|borrow(?:ed|ing)?|lend(?:ing)?|lent|hand(?:ing|ed)?\b(?=[^.!?\n]{0,40}\b(?:back|over)\b)|give\s+(?:it\s+)?back|giving\s+back|your\s+turn|my\s+turn|our\s+turn|(?:wait(?:ing)?|hold(?:ing)?\s+off)\s+(?:for|on|until)|claim(?:ed|ing|s)?|yield(?:ing)?|swap(?:ping)?|take\s+(?:it\s+)?over|let\s+(?:me|us|you)\s+(?:use|have|take)|can\s+(?:i|we|you)\s+(?:use|have|take)|use\s+of`;

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The coordinating phrase found (a host or resource near a coordination word in one sentence), or null. */
export function hostCoordination(text: string, hostNames: string[]): string | null {
  const names = hostNames.map((n) => n.trim()).filter((n) => n.length >= 2).map(esc);
  const target = [...names.map((n) => String.raw`\b${n}\b`), String.raw`\b(?:${RESOURCE})\b`].join('|');
  const verb = String.raw`\b(?:${VERB})`;
  const near = new RegExp(String.raw`(?:${target})[^.!?\n]{0,60}?(?:${verb})|(?:${verb})[^.!?\n]{0,60}?(?:${target})`, 'i');
  return near.exec(text)?.[0] ?? null;
}

export const HOST_COORD_REFUSAL =
  'Not sent: machines and GPUs are shared only through the queue, never by asking another project. Use claim_host (you are queued and woken when it is your turn) and release_host when done; list_hosts shows who holds what.';
