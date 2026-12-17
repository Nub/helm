import { useEffect, useMemo, useState } from 'react';
import type { KeyboardEvent, RefObject } from 'react';
import { useLive } from './api';
import type { Term } from './api';
import { acceptTerm, matchTerms } from './termmatch';
import type { TermMatch } from './termmatch';

/**
 * Glossary suggestions for a message box (spec: Glossary, "While typing"). The project's terms load once (and refresh
 * live); the word or phrase before the caret is matched in the browser. A row above the box shows the preferred name
 * and meaning; a tap, or Tab/Enter while one is highlighted, puts the term's reference in place of the typed text.
 * It never blocks sending: Enter only accepts once an arrow key has highlighted a row on desktop; Escape or typing on dismisses it.
 */
export function useTermSuggest(projectId: string | undefined, text: string, setText: (t: string) => void, ref: RefObject<HTMLTextAreaElement | null>) {
  const { data } = useLive<{ terms: Term[] }>(projectId ? `/api/projects/${projectId}/terms` : null, (m) => m.type === 'project' && m.projectId === projectId);
  const terms = useMemo(() => (data?.terms ?? []), [data]);
  const [caret, setCaret] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [hi, setHi] = useState(-1);
  const match: TermMatch | null = useMemo(() => {
    const m = matchTerms(terms, text, caret);
    return m && dismissed !== `${m.from}:${m.typed}` ? m : null;
  }, [terms, text, caret, dismissed]);
  useEffect(() => setHi(-1), [match?.from, match?.typed]);
  const accept = (t: Term) => {
    if (!match) return;
    const r = acceptTerm(text, match, t);
    setText(r.text);
    setCaret(r.caret);
    requestAnimationFrame(() => {
      const el = ref.current;
      if (!el) return;
      el.focus({ preventScroll: true });
      el.setSelectionRange(r.caret, r.caret);
    });
  };
  /** Call from the box's onKeyDown first; true when the key was used. */
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!match || e.nativeEvent.isComposing) return false;
    const n = match.hits.length;
    if (e.key === 'Escape') {
      setDismissed(`${match.from}:${match.typed}`);
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      setHi((h) => (e.key === 'ArrowDown' ? (h + 1) % n : (h - 1 + n) % n));
    } else if (e.key === 'Tab' && !e.shiftKey) {
      accept(match.hits[Math.max(hi, 0)].term);
    } else if (e.key === 'Enter' && hi >= 0 && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
      accept(match.hits[hi].term);
    } else return false;
    e.preventDefault();
    return true;
  };
  const sync = (el: HTMLTextAreaElement) => setCaret(el.selectionStart ?? el.value.length);
  const row = match ? <TermSuggestRow match={match} hi={hi} onPick={accept} /> : null;
  return { row, onKey, sync };
}

function TermSuggestRow({ match, hi, onPick }: { match: TermMatch; hi: number; onPick: (t: Term) => void }) {
  return (
    <div className="term-suggest" role="listbox" aria-label="Glossary suggestions">
      {match.hits.map((h, i) => (
        <button
          key={h.term.id}
          type="button"
          role="option"
          aria-selected={i === hi}
          className={`term-suggest-item ${i === hi ? 'on' : ''}`}
          // Keep the box focused (and the keyboard up) through the tap.
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => onPick(h.term)}
        >
          <span className="term-suggest-name">
            {h.term.name}
            {h.term.acronym && <span className="muted"> · {h.term.acronym}</span>}
          </span>
          <span className="term-suggest-meaning muted">{h.term.meaning}</span>
        </button>
      ))}
    </div>
  );
}
