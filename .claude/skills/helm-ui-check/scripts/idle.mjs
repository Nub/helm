#!/usr/bin/env node
// Idle cost: how much a Helm page paints and composites while nobody touches it.
//
//   node idle.mjs [--name N] [--routes '#/,#/p/{project}/work'] [--devices desktop,phone] [--secs 30]
//                 [--settle MS] [--label before] [--out FILE.json] [--css 'extra CSS'] [--url URL --token T]
//
// For each route and device: load it logged in, wait --settle ms (default 4000) for it to settle, then trace the
// whole browser for --secs seconds (default 30) with nothing touched. Prints one JSON line per page:
//   paintsPerSec   main-thread paint phases per second (0 when nothing on screen changes)
//   framesPerSec   compositor frames drawn per second (viz Display::DrawAndSwap)
//   paintMs, rasterMs, compositeMs, gpuMs   milliseconds per second spent painting, rasterising, in layer
//                  updates/commits, and in the viz/GPU process drawing frames
//   styleMs, layoutMs   style recalculation and layout, ms per second
//   animations     CSS animations running at the end (name, element, offscreen): what keeps the page drawing
// --css adds a style sheet to each page before measuring, to try a fix without a rebuild (e.g.
// "*{animation-play-state:paused!important}" or "*{backdrop-filter:none!important}").
// With --out the lines are also written to FILE.json as an array, for a before/after chart.
// Chromium runs with --disable-gpu (software compositing), so gpuMs is the compositor's drawing cost on the CPU:
// it rises and falls with what a real GPU would do (frames drawn, area re-blurred).
import { writeFileSync } from 'node:fs';
import { launch, DEVICES } from './browser.mjs';
import { parseArgs, defaultName, readInstance, login } from './scratch.mjs';

const o = parseArgs(process.argv.slice(2));
let url = o.url, cookie;
if (url) {
  url = String(url).replace(/\/?$/, '/');
  cookie = o.token ? await login(url, String(o.token)) : undefined;
} else {
  const name = String(o.name ?? defaultName());
  const inst = readInstance(name);
  if (!inst) { console.error(`No scratch server "${name}". Start one: node scratch.mjs start`); process.exit(1); }
  url = inst.url;
  cookie = inst.cookie;
}
const secs = Number(o.secs ?? 30);
const settle = Number(o.settle ?? 4000);
const devices = String(o.devices ?? 'desktop').split(',').map((s) => s.trim()).filter(Boolean);
for (const d of devices) if (!DEVICES[d]) { console.error(`Unknown device ${d}`); process.exit(2); }
let routes = String(o.routes ?? '#/').split(',').map((s) => s.trim()).filter(Boolean);
if (routes.some((r) => r.includes('{project}'))) {
  const r = await fetch(`${url}api/projects`, { headers: cookie ? { cookie } : {} });
  const id = r.ok ? (await r.json()).projects?.[0]?.id : null;
  if (!id) { console.error('A route uses {project} but the server has no project'); process.exit(1); }
  routes = routes.map((x) => x.replaceAll('{project}', id));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CATS = ['devtools.timeline', 'disabled-by-default-devtools.timeline', 'disabled-by-default-devtools.timeline.frame', 'viz', 'cc', 'gpu', 'blink', 'disabled-by-default-devtools.timeline.paint', 'disabled-by-default-blink.invalidation'];
const sum = (evs, names) => evs.filter((e) => names.includes(e.name) && e.ph === 'X').reduce((a, e) => a + (e.dur ?? 0), 0) / 1000;

const browser = await launch();
const rows = [];
try {
  for (const device of devices) {
    const page = await browser.page({ device, base: url, cookie, theme: 'dark' });
    for (const route of routes) {
      await page.go(route, { wait: 600 });
      if (o.css) await page.eval((css) => document.head.append(Object.assign(document.createElement('style'), { textContent: css })), String(o.css));
      await sleep(settle);
      const events = [];
      const off = browser.on((m) => { if (m.method === 'Tracing.dataCollected') events.push(...m.params.value); });
      const done = new Promise((res) => { const o2 = browser.on((m) => { if (m.method === 'Tracing.tracingComplete') { o2(); res(); } }); });
      await browser.send('Tracing.start', { transferMode: 'ReportEvents', traceConfig: { includedCategories: CATS, excludedCategories: ['*'] } });
      await sleep(secs * 1000);
      await browser.send('Tracing.end');
      await done;
      off();
      // Chromium 156 no longer emits per-element Paint events here: a paint is a main-thread paint lifecycle phase (one
      // per frame in which something in the page was repainted). Which elements keep it busy: the animations below.
      const paintPhases = events.filter((e) => e.name === 'LocalFrameView::RunPaintLifecyclePhase' && e.ph === 'X');
      // Running CSS animations: each keeps the compositor drawing frames even when nothing paints.
      const animations = await page.eval(() => document.getAnimations().filter((a) => a.playState === 'running').map((a) => {
        const t = a.effect?.target;
        const r = t?.getBoundingClientRect?.();
        const on = r && r.bottom > 0 && r.top < innerHeight && r.width > 0;
        return `${a.animationName ?? a.transitionProperty ?? 'anim'} ${t ? t.tagName.toLowerCase() + (t.classList.length ? '.' + [...t.classList].join('.') : '') : ''}${on ? '' : ' (offscreen)'}`;
      }));
      const per = (x) => Math.round((x / secs) * 100) / 100;
      const row = {
        route, device, secs,
        paintsPerSec: per(paintPhases.length),
        framesPerSec: per(events.filter((e) => e.name === 'Display::DrawAndSwap' && e.ph === 'X').length),
        paintMs: per(sum(events, ['LocalFrameView::RunPaintLifecyclePhase'])),
        rasterMs: per(sum(events, ['RasterTask', 'TileManager::FlushAndIssueSignals'])),
        compositeMs: per(sum(events, ['UpdateLayerTree', 'Layerize', 'Commit', 'CompositeLayers', 'PrePaint'])),
        gpuMs: per(sum(events, ['Display::DrawAndSwap'])),
        styleMs: per(sum(events, ['UpdateLayoutTree', 'RecalculateStyles'])),
        layoutMs: per(sum(events, ['Layout'])),
        animations,
      };
      if (o.label) row.label = String(o.label);
      rows.push(row);
      console.log(JSON.stringify(row));
    }
    await page.close();
  }
} finally {
  await browser.close();
}
if (o.out) writeFileSync(String(o.out), JSON.stringify(rows, null, 1));
