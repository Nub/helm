import { useEffect } from 'react';

/**
 * The one place that follows the visual viewport (what is on screen: smaller than the layout viewport while the iOS
 * keyboard is up, and moved down by `offsetTop` when iOS pans it to bring a field above the keyboard).
 *
 * `onViewport(fn)` calls fn on every change that can move what is visible: the visual viewport's resize and scroll
 * (keyboard up or down, pan, rotation) and the window's. Returns the unsubscribe.
 */
export function onViewport(fn: () => void): () => void {
  const vv = window.visualViewport;
  addEventListener('scroll', fn, { passive: true });
  addEventListener('resize', fn);
  vv?.addEventListener('resize', fn);
  vv?.addEventListener('scroll', fn);
  return () => {
    removeEventListener('scroll', fn);
    removeEventListener('resize', fn);
    vv?.removeEventListener('resize', fn);
    vv?.removeEventListener('scroll', fn);
  };
}

/** The visible band in layout-viewport (client) coordinates: what `position: fixed` and getBoundingClientRect use. */
export function visibleBand(): { top: number; bottom: number } {
  const vv = window.visualViewport;
  return vv ? { top: vv.offsetTop, bottom: vv.offsetTop + vv.height } : { top: 0, bottom: innerHeight };
}

const editable = (el: Element | null) =>
  !!el && (el.matches('input, textarea, select') || (el as HTMLElement).isContentEditable);

/**
 * WebKit in a Home Screen app (iOS/iPadOS 26) can leave the window at the keyboard-shrunk size after the keyboard
 * closes: innerHeight, the visual viewport and 100dvh all stay short, so `position: fixed; bottom` bars float mid-screen
 * and a 100dvh sticky sidebar ends there, with page background below. A synchronous re-layout of the page makes it
 * measure again. Done only when no field has focus (the keyboard is down) and the window is shorter than the tallest
 * it has been at this width (so a rotation or a narrower window is not mistaken for it). Returns the unsubscribe.
 */
export function healStuckViewport(): () => void {
  // Only installed apps: in a Safari tab the toolbars change innerHeight as you scroll, which is not this.
  const standalone = (navigator as { standalone?: boolean }).standalone || matchMedia('(display-mode: standalone)').matches;
  if (!standalone) return () => {};
  const tallest = new Map<number, number>();
  const note = () => {
    const w = Math.round(innerWidth);
    if (innerHeight > (tallest.get(w) ?? 0)) tallest.set(w, innerHeight);
  };
  const heal = () => {
    note();
    if (editable(document.activeElement)) return;
    if ((tallest.get(Math.round(innerWidth)) ?? 0) - innerHeight <= 4) return;
    const body = document.body;
    const x = scrollX;
    const y = scrollY;
    const was = body.style.display;
    body.style.display = 'none';
    void body.offsetHeight;
    body.style.display = was;
    scrollTo(x, y);
  };
  let timer = 0;
  // After the keyboard's closing animation; again when the app comes back to the front, where it also shows.
  const later = () => {
    clearTimeout(timer);
    timer = window.setTimeout(heal, 200);
  };
  const onVisible = () => {
    if (document.visibilityState === 'visible') later();
  };
  note();
  addEventListener('resize', note);
  addEventListener('focusout', later);
  addEventListener('pageshow', later);
  document.addEventListener('visibilitychange', onVisible);
  return () => {
    clearTimeout(timer);
    removeEventListener('resize', note);
    removeEventListener('focusout', later);
    removeEventListener('pageshow', later);
    document.removeEventListener('visibilitychange', onVisible);
  };
}

/**
 * While the phone's or iPad's on-screen keyboard is up, publish the visible band to CSS so docked things stay usable:
 * - `html.kb-open`: the bottom tab bar hides (it would sit just above the keyboard, over any composer docked there,
 *   and is no use while typing);
 * - `--vvh`: the visible height, for panels sized to the screen;
 * - `--vvtop`: how far iOS has panned the visible band down from the layout viewport's top (offsetTop), for panels
 *   that must start at the top of what is visible (sheets: the chat's message box then sits just above the keyboard
 *   whatever iOS scrolled);
 * - `html.kb-tight`: under 320 px are left (a phone in landscape): panels drop what they can spare;
 * - `--chrome-bottom: 0px`: the hidden tab bar no longer takes room;
 * - `--kb`: how far the keyboard's top edge is above the layout viewport's bottom, for things docked at the bottom
 *   (fixed or sticky) to sit just above it. It counts the pan, so it is 0 when iOS has already scrolled the docked
 *   field into view and never counts twice.
 * A floating or split iPad keyboard does not shrink the visual viewport: nothing is published, the page stays as is.
 * Mounted once by the app shell. Updates in the event itself, before the next paint, so nothing jumps a frame late.
 */
export function useKeyboardInset() {
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const html = document.documentElement;
    const root = html.style;
    const clear = () => {
      html.classList.remove('kb-open', 'kb-tight');
      for (const p of ['--vvh', '--vvtop', '--kb', '--chrome-bottom']) root.removeProperty(p);
    };
    const update = () => {
      // Pinch zoom also shrinks the visual viewport; only an unzoomed one that lost 120 px or more is the keyboard.
      if (vv.scale < 1.05 && vv.height < window.innerHeight - 120) {
        html.classList.add('kb-open');
        html.classList.toggle('kb-tight', vv.height < 320);
        const top = Math.max(0, Math.round(vv.offsetTop));
        root.setProperty('--vvh', `${Math.round(vv.height)}px`);
        root.setProperty('--vvtop', `${top}px`);
        root.setProperty('--kb', `${Math.max(0, Math.round(window.innerHeight - top - vv.height))}px`);
        root.setProperty('--chrome-bottom', '0px');
      } else clear();
    };
    // Window resize as well: a rotation changes innerHeight with the keyboard up.
    const off = onViewport(update);
    update();
    const unheal = healStuckViewport();
    return () => {
      off();
      unheal();
      clear();
    };
  }, []);
}
