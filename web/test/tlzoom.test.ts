// The Timeline's pan and zoom maths (web/src/tlzoom.ts): `node --test web/test/tlzoom.test.ts`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_PPH, MIN_PPH, clampScale, clampScroll, earlierDays, isDrag, pinch, presetAt, readScale, shiftForEarlier, wheelFactor, zoomAt } from '../src/tlzoom.ts';

const g = { hours: 31 * 24, extra: 100, width: 1000 };
const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-6, `${a} ≈ ${b}`);

test('scale stays within the presets range', () => {
  assert.equal(clampScale(500), MAX_PPH);
  assert.equal(clampScale(0.1), MIN_PPH);
  assert.equal(clampScale(NaN), MIN_PPH);
  assert.equal(clampScale(10), 10);
});

test('scroll is kept inside the canvas', () => {
  assert.equal(clampScroll(-50, 10, g), 0);
  assert.equal(clampScroll(1e9, 10, g), 744 * 10 + 100 - 1000);
  assert.equal(clampScroll(300, 1, { hours: 10, extra: 0, width: 1000 }), 0); // canvas narrower than the view
});

test('zoom keeps the time under the pointer in place', () => {
  const v = { pph: 10, scroll: 2000 };
  const at = 400;
  const hoursBefore = (v.scroll + at) / v.pph;
  const z = zoomAt(v, at, 2, g);
  assert.equal(z.pph, 20);
  near((z.scroll + at) / z.pph, hoursBefore);
  // Zooming out and back in returns to the same view.
  const back = zoomAt(zoomAt(v, at, 0.5, g), at, 2, g);
  near(back.pph, v.pph);
  near(back.scroll, v.scroll);
});

test('zoom is clamped at both ends and at the loaded start', () => {
  assert.equal(zoomAt({ pph: 60, scroll: 0 }, 0, 4, g).pph, MAX_PPH);
  assert.equal(zoomAt({ pph: 2, scroll: 0 }, 0, 0.1, g).pph, MIN_PPH);
  assert.equal(zoomAt({ pph: 10, scroll: 100 }, 500, 0.5, g).scroll, 0);
});

test('pinch zooms around its centre and pans with it', () => {
  const v = { pph: 10, scroll: 2000 };
  const z = pinch(v, 300, 100, 300, 200, g);
  assert.equal(z.pph, 20);
  near((z.scroll + 300) / 20, (2000 + 300) / 10);
  const moved = pinch(v, 300, 100, 350, 100, g); // fingers slid right 50 px: earlier time comes into view
  assert.equal(moved.pph, 10);
  assert.equal(moved.scroll, 1950);
});

test('wheel: down zooms out, up zooms in, lines count as 16 px, one event is bounded', () => {
  assert.ok(wheelFactor(100) < 1);
  assert.ok(wheelFactor(-100) > 1);
  near(wheelFactor(3, 1), wheelFactor(48));
  near(wheelFactor(10_000), wheelFactor(200));
});

test('presets: the chosen chip, and the stored zoom from either form', () => {
  const p = { day: 64, d3: 18, week: 7, month: 1.6 };
  assert.equal(presetAt(18.2, p), 'd3');
  assert.equal(presetAt(12, p), null);
  assert.equal(readScale('week', p, 18), 7);
  assert.equal(readScale('12.5', p, 18), 12.5);
  assert.equal(readScale('999', p, 18), MAX_PPH);
  assert.equal(readScale(null, p, 18), 18);
  assert.equal(readScale('junk', p, 18), 18);
});

test('earlier data: loads more near the start, up to the API limit', () => {
  assert.equal(earlierDays(5000, 1000, 31), null);
  assert.equal(earlierDays(500, 1000, 31), 62);
  assert.equal(earlierDays(0, 1000, 62), 90);
  assert.equal(earlierDays(0, 1000, 90), null);
  assert.equal(shiftForEarlier(100, 31 * 24, 2), 100 + 1488);
});

test('a drag is more than a few px', () => {
  assert.equal(isDrag(3, 3), false);
  assert.equal(isDrag(6), true);
});

test('ctrl+wheel: a mouse notch pans, a trackpad pinch zooms', async () => {
  const { isPinchWheel } = await import('../src/tlzoom.ts');
  const w = (deltaY: number, deltaMode = 0, ctrlKey = true, deltaX = 0) => ({ ctrlKey, deltaX, deltaY, deltaMode });
  assert.equal(isPinchWheel(w(100)), false); // Chrome mouse notch
  assert.equal(isPinchWheel(w(-120)), false);
  assert.equal(isPinchWheel(w(3, 1)), false); // Firefox lines
  assert.equal(isPinchWheel(w(2.37)), true); // pinch
  assert.equal(isPinchWheel(w(-4)), true);
  assert.equal(isPinchWheel(w(100, 0, false)), false); // no ctrl: never a pinch
});

test('lanes stack at most 3 tiles by importance, then recency; the rest fold into +N groups', async () => {
  const { stackRows } = await import('../src/tlzoom.ts');
  const t = (id: string, left: number, x2: number, importance = 3, recent = 0) => ({ id, left, x2, importance, recent });
  // Five tiles over the same stretch: the two most important and the most recent of the rest are stacked.
  const r = stackRows([t('a', 0, 100, 3, 1), t('b', 0, 100, 5), t('c', 10, 100, 3, 9), t('d', 20, 100, 4), t('e', 30, 100, 3, 2)], 3, 8, 80);
  assert.deepEqual([...r.rows.entries()], [['b', 0], ['d', 1], ['c', 2]]);
  assert.equal(r.used, 3);
  assert.deepEqual(r.groups, [{ x1: 0, ids: ['a', 'e'] }]);
  // Tiles that do not overlap share a row; nothing folds.
  const s = stackRows([t('a', 0, 100), t('b', 120, 200), t('c', 50, 150)], 3, 8, 80);
  assert.equal(s.rows.get('a'), s.rows.get('b'));
  assert.equal(s.used, 2);
  assert.equal(s.groups.length, 0);
  // Folded tiles far apart make separate groups.
  const g = stackRows([t('a', 0, 100), t('b', 0, 100), t('c', 500, 600), t('d', 500, 600)], 1, 8, 80);
  assert.deepEqual(g.groups.map((x) => x.ids), [['b'], ['d']]);
});

test('a selection fits in view, centred on the task, and the animation lands on it', async () => {
  const { fitView, tween } = await import('../src/tlzoom.ts');
  // Task at hour 100; its related tasks reach back to hour 90 and on to hour 104: 10 h on the wider side.
  const v = fitView(100, 90, 104, g, 60);
  near(v.pph, (1000 / 2 - 60) / 10);
  near((v.scroll + 500) / v.pph, 100);
  // A lone short task zooms in no further than Day.
  assert.equal(fitView(100, 100, 100.1, g).pph, MAX_PPH);
  const a = { pph: 7, scroll: 3000 };
  assert.deepEqual(tween(a, v, 1, g), v);
  near(tween(a, v, 0, g).pph, a.pph);
  near(tween(a, v, 0, g).scroll, a.scroll);
  const mid = tween(a, v, 0.5, g);
  assert.ok(mid.pph > a.pph && mid.pph < v.pph);
});

test('lanes sort by running first, then latest activity, then name', async () => {
  const { laneOrderByActivity } = await import('../src/tlzoom.ts');
  const t = (lane: string, end: number | null, active = false) => ({ lane, end, active });
  const order = laneOrderByActivity([t('B', 50), t('A', 50), t('Unsorted · x', 90), t('C', 10, true), t('D', null), t('A', 5)], 100);
  assert.deepEqual(order, ['C', 'D', 'Unsorted · x', 'A', 'B']);
});

test('quiet stretches over the threshold fold, keeping a margin beside the work', async () => {
  const { quietGaps } = await import('../src/tlzoom.ts');
  // Work 0-2 h and 10-11 h, a marker at 20 h, loaded up to 30 h: gaps 2-10 (8 h), 11-20 (9 h), 20-30 (10 h, to now).
  assert.deepEqual(quietGaps([[0, 2], [10, 11], [20, 20]], 0, 30, 3, 0.5), [{ a: 2.5, b: 9.5 }, { a: 11.5, b: 19.5 }, { a: 20.5, b: 30 }]);
  // A gap of 2 h stays; overlapping work counts once; quiet from the loaded start folds from the start itself.
  assert.deepEqual(quietGaps([[5, 8], [6, 7], [10, 12]], 0, 12, 3, 0.5), [{ a: 0, b: 4.5 }]);
  assert.deepEqual(quietGaps([], 0, 2, 3), []);
});

test('the folded axis: a fold takes FOLD_W px, time either side keeps its scale, and x maps back to the time', async () => {
  const { foldX, foldHour, FOLD_W } = await import('../src/tlzoom.ts');
  const folds = [{ a: 10, b: 20 }, { a: 30, b: 40 }];
  const pph = 10;
  near(foldX(5, pph, folds), 50);
  near(foldX(10, pph, folds), 100);
  near(foldX(20, pph, folds), 100 + FOLD_W);
  near(foldX(25, pph, folds), 150 + FOLD_W);
  near(foldX(40, pph, folds), 200 + 2 * FOLD_W);
  near(foldX(15, pph, folds), 100 + FOLD_W / 2); // inside a fold: evenly across its band
  for (const h of [0, 3, 10, 12.5, 20, 29, 35, 50]) near(foldHour(foldX(h, pph, folds), pph, folds), h);
  // Zoomed out so far a stretch is narrower than a band: it is drawn as is, never wider.
  near(foldX(20, 1, [{ a: 10, b: 20 }]), 20);
  // Monotonic: later is always further right.
  let last = -1;
  for (let h = 0; h < 50; h += 0.5) {
    const x = foldX(h, 3, folds);
    assert.ok(x > last);
    last = x;
  }
});

test('zoom, fit and the canvas follow the folds', async () => {
  const { zoomAt, fitView, foldX, foldHour, clampScroll, shiftForEarlier, FOLD_W } = await import('../src/tlzoom.ts');
  const folds = [{ a: 100, b: 600 }];
  const fg = { ...g, folds };
  // The canvas loses the folded hours.
  assert.equal(clampScroll(1e9, 10, fg), (744 - 500) * 10 + FOLD_W + 100 - 1000);
  // Zoom keeps the time under the pointer, across a fold.
  const v = { pph: 10, scroll: 900 };
  const h0 = foldHour(v.scroll + 300, v.pph, folds);
  const z = zoomAt(v, 300, 2, fg);
  near(foldHour(z.scroll + 300, z.pph, folds), h0);
  // A selection spanning a fold fits on screen counting the band, not the quiet hours.
  const f = fitView(650, 90, 660, fg, 60);
  assert.ok(f.pph > 1.6);
  near(Math.max(foldX(650, f.pph, folds) - foldX(90, f.pph, folds), foldX(660, f.pph, folds) - foldX(650, f.pph, folds)), 500 - 60);
  // Earlier data: the same time stays at the left edge though the folds moved with the start.
  const s = shiftForEarlier(900, 24, 10, folds, [{ a: 124, b: 624 }]);
  near(foldHour(s, 10, [{ a: 124, b: 624 }]), foldHour(900, 10, folds) + 24);
});

test('the view opens on the last 24 hours with now at the right', async () => {
  const { openView, foldX } = await import('../src/tlzoom.ts');
  const og = { ...g, extra: 300 };
  const v = openView(744, 24, og, 200);
  near(v.pph, 800 / 24);
  near(foldX(744, v.pph) - v.scroll, 800);
  // A quiet night folded inside those 24 hours leaves room to zoom in further.
  const w = openView(744, 24, { ...og, folds: [{ a: 725, b: 735 }] }, 200);
  assert.ok(w.pph > v.pph);
});

test('lanes idle for 7 days fold into Older; running lanes never do', async () => {
  const { laneGroups } = await import('../src/tlzoom.ts');
  const D = 24 * 3600_000;
  const now = 30 * D;
  const t = (lane: string, end: number | null, active = false) => ({ lane, end, active });
  const r = laneGroups([t('A', now - D), t('B', now - 10 * D), t('C', now - 20 * D, true), t('D', now - 8 * D), t('E', null)], now);
  assert.deepEqual(r.recent, ['C', 'E', 'A']);
  assert.deepEqual(r.older, ['D', 'B']);
});
