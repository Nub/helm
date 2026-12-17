import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Markdown } from './ui';
import { when } from './time';
import { MultiCompare } from './multicompare';

/**
 * The one version browser, for a preview's versions (more.tsx PreviewViewer) and a tile's history (dashboards.tsx
 * TileFull): a filmstrip of every version (time, commit), arrow keys and a swipe to step, and Compare to pick two
 * and see them on the slider. Under it, the version's commit, the task that made it and how it was captured.
 */
export type Recipe = { command?: string; route?: string; device?: string; commit?: string; notes?: string };
export type VersionItem = {
  key: string | number;
  at: number;
  commit: string | null;
  taskId: string | null;
  /** An image of it (the filmstrip thumb and the compare side), or null. */
  image: { src: string; width?: number | null; height?: number | null } | null;
  /** A thumb for one without an image: a value, a word. */
  thumb?: ReactNode;
  recipe?: Recipe | null;
};

const short = (c: string | null | undefined) => (c ? c.slice(0, 7) : null);
const name = (items: VersionItem[], i: number) => (i === items.length - 1 ? 'Now' : `v${i + 1}`);

export function VersionBrowser({ items, at, onAt, children }: { items: VersionItem[]; at: number; onAt: (i: number) => void; children: ReactNode }) {
  const n = items.length;
  const [comparing, setComparing] = useState(false);
  // The two compared, oldest first: the version before the one shown and the one shown.
  const [pair, setPair] = useState<[number, number]>(() => [Math.max(0, at - 1), at]);
  const strip = useRef<HTMLDivElement>(null);
  const withImages = items.filter((x) => x.image).length;
  const canCompare = withImages >= 2;

  // Arrow keys step through the versions (not while typing, nor on the slider, which takes them itself).
  useEffect(() => {
    if (comparing) return;
    const f = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || t?.closest?.('input, textarea, select, [contenteditable]')) return;
      if (e.key === 'ArrowLeft' && at > 0) onAt(at - 1);
      else if (e.key === 'ArrowRight' && at < n - 1) onAt(at + 1);
      else return;
      e.preventDefault();
    };
    addEventListener('keydown', f);
    return () => removeEventListener('keydown', f);
  }, [at, n, comparing]);
  // The shown version stays in view on the strip.
  useEffect(() => {
    strip.current?.querySelector<HTMLElement>('.vb-frame.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [at, comparing]);

  // A horizontal swipe over the version steps to the next or the one before.
  const touch = useRef<{ x: number; y: number } | null>(null);
  const swipe = {
    onTouchStart: (e: React.TouchEvent) => {
      const p = e.touches[0];
      touch.current = e.touches.length === 1 ? { x: p.clientX, y: p.clientY } : null;
    },
    onTouchEnd: (e: React.TouchEvent) => {
      const s = touch.current;
      touch.current = null;
      const p = e.changedTouches[0];
      if (!s || !p) return;
      const dx = p.clientX - s.x;
      const dy = p.clientY - s.y;
      if (Math.abs(dx) < 60 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
      if (dx < 0 && at < n - 1) onAt(at + 1);
      if (dx > 0 && at > 0) onAt(at - 1);
    },
  };

  const startCompare = () => {
    const imgs = items.map((x, i) => (x.image ? i : -1)).filter((i) => i >= 0);
    const b = items[at].image ? at : imgs[imgs.length - 1];
    const a = imgs.filter((i) => i < b).pop() ?? imgs.find((i) => i !== b)!;
    setPair(a < b ? [a, b] : [b, a]);
    setComparing(true);
  };
  // In compare, a tap on a frame swaps it in for the one of the two nearer to it.
  const tap = (i: number) => {
    if (!comparing) return onAt(i);
    if (!items[i].image || pair.includes(i)) return;
    const [a, b] = pair;
    const next: [number, number] = Math.abs(i - a) <= Math.abs(i - b) ? [i, b] : [a, i];
    setPair(next[0] < next[1] ? next : [next[1], next[0]]);
  };
  const label = (i: number) => `${name(items, i)} · ${short(items[i].commit) ?? when(items[i].at)}`;
  const cur = items[comparing ? pair[1] : at];

  return (
    <div className="vb">
      <div className="vb-bar">
        <span className="muted small">
          {comparing ? `Comparing ${name(items, pair[0])} and ${name(items, pair[1])}` : `${name(items, at)} of ${n} versions`}
        </span>
        <span className="spacer" />
        {canCompare && (
          <button type="button" className={`btn small ${comparing ? '' : 'quiet'}`} onClick={() => (comparing ? setComparing(false) : startCompare())} aria-pressed={comparing}>
            {comparing ? 'Done' : 'Compare'}
          </button>
        )}
      </div>
      <div className="vb-strip" ref={strip} role="listbox" aria-label="Versions">
        {items.map((x, i) => {
          const on = comparing ? pair.includes(i) : i === at;
          return (
            <button
              key={x.key}
              type="button"
              role="option"
              aria-selected={on}
              className={`vb-frame ${on ? 'on' : ''} ${comparing && !x.image ? 'off' : ''}`}
              onClick={() => tap(i)}
              aria-label={`${name(items, i)}, ${when(x.at)}${x.commit ? `, commit ${short(x.commit)}` : ''}`}
            >
              <span className="vb-thumb">{x.image ? <img src={x.image.src} alt="" loading="lazy" /> : <span className="vb-thumb-text">{x.thumb ?? name(items, i)}</span>}</span>
              <span className="vb-cap small">
                <strong>{name(items, i)}</strong> {when(x.at)}
              </span>
              <span className="vb-cap small muted mono">{short(x.commit) ?? ' '}</span>
            </button>
          );
        })}
      </div>
      {comparing ? (
        <MultiCompare
          key={pair.join('-')}
          images={pair.map((i) => ({ label: label(i), src: items[i].image!.src, width: items[i].image!.width, height: items[i].image!.height }))}
          reference={null}
        />
      ) : (
        <div className="vb-shown" {...swipe}>
          {children}
        </div>
      )}
      <VersionMeta x={cur} />
    </div>
  );
}

/** What made a version: its commit, its task and how it was captured. */
function VersionMeta({ x }: { x: VersionItem }) {
  const r = x.recipe;
  if (!x.commit && !x.taskId && !r) return null;
  return (
    <div className="vb-meta small muted">
      <span>
        {x.commit && (
          <>
            <code>{short(x.commit)}</code>{' '}
          </>
        )}
        {when(x.at)}
        {x.taskId && (
          <>
            {' · '}
            <Markdown className="inline-md" text={`[[${x.taskId}]]`} />
          </>
        )}
      </span>
      {r && (r.command || r.route || r.device) && (
        <span className="vb-recipe">
          {r.command && <code>{r.command}</code>}
          {[r.route, r.device].filter(Boolean).join(' · ')}
        </span>
      )}
    </div>
  );
}
