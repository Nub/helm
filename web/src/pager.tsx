import { useEffect, useRef } from 'react';

/**
 * The end of a paged list (api.ts usePages): "Show N more" while there is more, loading the next page when tapped, or
 * by itself when it scrolls into view (`auto`, for lists the user scrolls through: the gallery, past agents). Rows load
 * below what is shown, so the scroll position stays where it is.
 */
export function LoadMore({ more, busy, error, left, auto = false, label = 'Show more' }: { more: (() => void) | null; busy: boolean; error?: string | null; left?: number; auto?: boolean; label?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!auto || !el || !more || busy || error) return;
    // Starts loading a screen before the end comes into view.
    const io = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && more(), { rootMargin: '0px 0px 600px 0px' });
    io.observe(el);
    return () => io.disconnect();
  }, [auto, more, busy, error]);
  if (!more) return null;
  return (
    <div className="load-more" ref={ref}>
      <button type="button" className="btn small" onClick={more} disabled={busy} aria-busy={busy || undefined}>
        {busy ? 'Loading…' : `${label}${left && left > 0 ? ` (${left} more)` : ''}`}
      </button>
      {error && <span className="error-text small">{error}</span>}
    </div>
  );
}
