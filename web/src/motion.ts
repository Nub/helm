// The "working" pulses are the only thing that keeps an idle Helm page drawing: each running CSS animation makes the
// browser composite 60 frames a second, for hours if the tab is left open. So the page goes still (html.still, which
// styles.css uses to stop the pulses) after a while with no input, and whenever the tab is hidden; any input brings
// the pulse back at once. Anyone looking at the page while using it sees the same thing as before.

const IDLE_MS = 30_000;
const INPUT = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'scroll', 'focus'] as const;

export function startMotionIdle(root: HTMLElement = document.documentElement): () => void {
  let timer = 0;
  let last = 0;
  const still = (on: boolean) => root.classList.toggle('still', on);
  const arm = () => {
    clearTimeout(timer);
    timer = window.setTimeout(() => still(true), IDLE_MS);
  };
  const wake = () => {
    if (document.hidden) return;
    // pointermove and scroll fire many times a second; re-arm at most every 250 ms.
    const now = Date.now();
    if (now - last < 250 && !root.classList.contains('still')) return;
    last = now;
    still(false);
    arm();
  };
  const visibility = () => {
    if (document.hidden) {
      clearTimeout(timer);
      still(true);
    } else wake();
  };
  for (const e of INPUT) window.addEventListener(e, wake, { passive: true, capture: true });
  document.addEventListener('visibilitychange', visibility);
  visibility();
  return () => {
    clearTimeout(timer);
    for (const e of INPUT) window.removeEventListener(e, wake, { capture: true });
    document.removeEventListener('visibilitychange', visibility);
    still(false);
  };
}
