// Headless Chromium driven over the DevTools protocol, with no npm dependency (Node's own WebSocket).
// Phone emulation the way Helm is used: iPhone sizes, dark theme, home-screen mode (navigator.standalone and safe
// areas; the display-mode media query cannot be emulated),
// touch input, and a simulated iOS keyboard that shrinks visualViewport like Safari does.
//
//   import { launch, DEVICES } from './browser.mjs';
//   const b = await launch();
//   const p = await b.page({ device: 'phone', base: inst.url, cookie: inst.cookie });
//   await p.go('#/');  await p.shot('/path/out.png');  console.log(await p.audit(), p.errors);
//   await b.close();
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const IOS_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const IPAD_UA = 'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

/** Sizes in CSS pixels; safe areas are what iOS reports in a home-screen web app, portrait. */
export const DEVICES = {
  phone: { width: 390, height: 844, dpr: 3, mobile: true, ua: IOS_UA, safe: { top: 47, bottom: 34, left: 0, right: 0 }, kb: 336, kbLand: 209 }, // iPhone 13/14
  iphone15: { width: 393, height: 852, dpr: 3, mobile: true, ua: IOS_UA, safe: { top: 59, bottom: 34, left: 0, right: 0 }, kb: 336 },
  promax: { width: 430, height: 932, dpr: 3, mobile: true, ua: IOS_UA, safe: { top: 59, bottom: 34, left: 0, right: 0 }, kb: 346 },
  se: { width: 375, height: 667, dpr: 2, mobile: true, ua: IOS_UA, safe: { top: 20, bottom: 0, left: 0, right: 0 }, kb: 260 },
  ipad: { width: 820, height: 1180, dpr: 2, mobile: true, ua: IPAD_UA, safe: { top: 24, bottom: 20, left: 0, right: 0 }, kb: 400, kbLand: 460 },
  desktop: { width: 1280, height: 900, dpr: 1, mobile: false },
  laptop: { width: 1024, height: 768, dpr: 1, mobile: false },
};

export function findChromium() {
  if (process.env.CHROMIUM) return process.env.CHROMIUM;
  for (const c of ['chromium', 'chromium-browser', 'google-chrome-stable', 'google-chrome']) {
    try {
      return execFileSync('sh', ['-c', `command -v ${c}`], { encoding: 'utf8' }).trim();
    } catch { /* next */ }
  }
  throw new Error('No Chromium on PATH. Set CHROMIUM=/path/to/chromium.');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Profiles (about 100 MB each) left by runs that were killed: anything older than six hours goes. */
function sweepProfiles() {
  const cutoff = Date.now() - 6 * 3600 * 1000;
  for (const name of readdirSync(tmpdir())) {
    if (!name.startsWith('huc-chrome-')) continue;
    const dir = join(tmpdir(), name);
    try {
      if (statSync(dir).mtimeMs < cutoff) rmSync(dir, { recursive: true, force: true });
    } catch { /* gone, or not ours */ }
  }
}

export async function launch({ headless = true, chromium = findChromium() } = {}) {
  sweepProfiles();
  const profile = mkdtempSync(join(tmpdir(), 'huc-chrome-'));
  // Removed on close, and if the script exits without closing (a thrown error), on the way out.
  const dropProfile = () => rmSync(profile, { recursive: true, force: true });
  process.once('exit', dropProfile);
  // --no-sandbox: Chromium's sandbox needs user namespaces or a setuid helper, which a Nix-built Chromium run from an
  // agent's shell cannot assume. Acceptable because this browser only ever loads the local scratch server.
  const args = [
    headless ? '--headless=new' : '', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run',
    '--no-default-browser-check', '--hide-scrollbars', '--mute-audio', '--no-sandbox', '--disable-gpu',
    // Headless Chromium has no pointing device, so (pointer: fine) and (hover: hover) would be false even at desktop
    // size and mouse-only features (drag handles) would never show. Report a mouse; phones get touch emulation on top,
    // which makes them coarse again.
    '--blink-settings=primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2',
    'about:blank',
  ].filter(Boolean);
  const proc = spawn(chromium, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  const wsUrl = await new Promise((res, rej) => {
    let buf = '';
    const t = setTimeout(() => rej(new Error(`Chromium did not start: ${buf.slice(-500)}`)), 20000);
    proc.stderr.on('data', (d) => {
      buf += d;
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf);
      if (m) { clearTimeout(t); res(m[1]); }
    });
    proc.once('exit', (c) => { clearTimeout(t); rej(new Error(`Chromium exited (${c}): ${buf.slice(-500)}`)); });
  });
  proc.stderr.resume();
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('CDP connect failed')); });
  let id = 0;
  const pending = new Map();
  const listeners = new Set();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const { res, rej, method } = pending.get(m.id);
      pending.delete(m.id);
      m.error ? rej(new Error(`${method}: ${m.error.message}`)) : res(m.result);
    } else if (m.method) for (const l of listeners) l(m);
  };
  const send = (method, params = {}, sessionId) => new Promise((res, rej) => {
    const n = ++id;
    pending.set(n, { res, rej, method });
    ws.send(JSON.stringify({ id: n, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  const browser = {
    send,
    on: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    page: (opts) => newPage(browser, opts),
    /** Grant permissions without a prompt, e.g. grant(url, ['notifications']) before testing Web Push. */
    grant: (origin, permissions) => send('Browser.grantPermissions', { origin: new URL(origin).origin, permissions }),
    /**
     * The newest service worker of an origin, attached: { url, eval(fn, ...args) } running in the worker (show or
     * list notifications, dispatch a notificationclick, read its caches). Ask again after an update for the new one.
     */
    async worker(origin, timeout = 10000) {
      const o = new URL(origin).origin;
      const end = Date.now() + timeout;
      let t;
      while (!(t = (await send('Target.getTargets')).targetInfos.filter((i) => i.type === 'service_worker' && i.url.startsWith(o)).pop())) {
        if (Date.now() > end) throw new Error(`No service worker for ${o}`);
        await sleep(200);
      }
      const { sessionId } = await send('Target.attachToTarget', { targetId: t.targetId, flatten: true });
      return {
        url: t.url,
        async eval(fn, ...args) {
          const r = await send('Runtime.evaluate', { expression: `(${fn})(...${JSON.stringify(args)})`, awaitPromise: true, returnByValue: true }, sessionId);
          if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
          return r.result.value;
        },
      };
    },
    async close() {
      try { await send('Browser.close'); } catch { /* already gone */ }
      ws.close();
      await Promise.race([new Promise((r) => proc.once('exit', r)), sleep(3000)]);
      if (proc.exitCode === null) proc.kill('SIGKILL');
      dropProfile();
      process.off('exit', dropProfile);
    },
  };
  return browser;
}

/**
 * opts: device (name or object), base (server URL), cookie ("helm_session=..."), theme ('dark'|'light'),
 * standalone (home-screen mode with safe areas; default true on phones), keyboard (simulated iOS keyboard; default
 * true on phones).
 */
async function newPage(browser, opts = {}) {
  const d = typeof opts.device === 'object' ? opts.device : DEVICES[opts.device ?? 'phone'];
  if (!d) throw new Error(`Unknown device "${opts.device}". Known: ${Object.keys(DEVICES).join(', ')}`);
  const base = opts.base ?? '';
  const theme = opts.theme ?? 'dark';
  const standalone = opts.standalone ?? d.mobile;
  const kb = opts.keyboard ?? d.mobile;
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
  const s = (method, params) => browser.send(method, params, sessionId);
  const errors = [];
  const inflight = new Map();
  let lastNet = Date.now();
  let loaded = null;
  const off = browser.on((m) => {
    if (m.sessionId !== sessionId) return;
    const p = m.params;
    if (m.method === 'Runtime.exceptionThrown') errors.push(p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text);
    else if (m.method === 'Runtime.consoleAPICalled' && p.type === 'error') errors.push(p.args.map((a) => a.value ?? a.description ?? '').join(' '));
    else if (m.method === 'Network.requestWillBeSent' && p.type !== 'EventSource') { inflight.set(p.requestId, 1); lastNet = Date.now(); }
    else if (m.method === 'Network.loadingFinished' || m.method === 'Network.loadingFailed') { inflight.delete(p.requestId); lastNet = Date.now(); }
    else if (m.method === 'Page.loadEventFired') loaded?.();
  });
  await Promise.all(['Page.enable', 'Runtime.enable', 'Network.enable'].map((m) => s(m)));
  await s('Emulation.setDeviceMetricsOverride', { width: d.width, height: d.height, deviceScaleFactor: d.dpr, mobile: d.mobile, screenWidth: d.width, screenHeight: d.height });
  if (d.mobile) {
    await s('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await s('Emulation.setEmitTouchEventsForMouse', { enabled: true, configuration: 'mobile' });
  }
  if (d.ua) await s('Emulation.setUserAgentOverride', { userAgent: d.ua, platform: 'iPhone' });
  await s('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }, ...(standalone ? [{ name: 'display-mode', value: 'standalone' }] : [])] });
  if (opts.timezone) await s('Emulation.setTimezoneOverride', { timezoneId: opts.timezone });
  let safeAreas = false;
  if (standalone && d.safe) {
    try {
      await s('Emulation.setSafeAreaInsetsOverride', { insets: d.safe });
      safeAreas = true;
    } catch { /* older Chromium: env(safe-area-inset-*) stays 0 */ }
    await s('Page.addScriptToEvaluateOnNewDocument', { source: "Object.defineProperty(navigator, 'standalone', { value: true });" });
  }
  if (kb) await s('Page.addScriptToEvaluateOnNewDocument', { source: `(${fakeKeyboard})()` });
  if (opts.cookie) {
    const [name, ...v] = opts.cookie.split('=');
    await s('Network.setCookie', { name, value: v.join('='), url: base });
  }

  const evaluate = async (fn, ...args) => {
    const expression = typeof fn === 'function' ? `(${fn})(...${JSON.stringify(args)})` : fn;
    const r = await s('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  const center = async (sel) => {
    const c = await evaluate((q) => {
      const el = document.querySelector(q);
      if (!el) return null;
      el.scrollIntoView({ block: 'nearest' });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }, sel);
    if (!c) throw new Error(`No element matches ${sel}`);
    return c;
  };
  const touch = (type, pts) => s('Input.dispatchTouchEvent', { type, touchPoints: pts });
  let landscape = false;

  const page = {
    device: d, sessionId, errors, safeAreas, send: s, eval: evaluate,
    /** Navigate to base + route ("#/p/..."), wait for load and for the network to settle (the SSE stream is ignored). */
    async go(route = '#/', { wait = 600, timeout = 15000 } = {}) {
      const done = new Promise((r) => { loaded = r; });
      const nav = await s('Page.navigate', { url: /^(https?|data|about):/.test(route) ? route : base + route });
      if (nav.errorText) throw new Error(`navigate ${route}: ${nav.errorText}`);
      // A hash change in the same document has no loaderId and fires no load event: only wait for the network.
      if (nav.loaderId) await Promise.race([done, sleep(timeout)]);
      lastNet = Math.max(lastNet, Date.now() - 300);
      const end = Date.now() + timeout;
      while (Date.now() < end && (inflight.size > 0 || Date.now() - lastNet < 400)) await sleep(50);
      await sleep(wait);
    },
    /** Wait until a selector matches (or the timeout passes; returns false then). */
    async waitFor(sel, timeout = 8000) {
      const end = Date.now() + timeout;
      while (Date.now() < end) {
        if (await evaluate((q) => !!document.querySelector(q), sel)) return true;
        await sleep(100);
      }
      return false;
    },
    async shot(path, { full = false } = {}) {
      mkdirSync(dirname(path), { recursive: true });
      let params = { format: 'png' };
      if (full) {
        const m = await s('Page.getLayoutMetrics');
        const sz = m.cssContentSize ?? m.contentSize;
        params = { ...params, captureBeyondViewport: true, clip: { x: 0, y: 0, width: d.width, height: Math.ceil(sz.height), scale: 1 } };
      }
      const drawn = kb && !full && (await evaluate(drawKeyboard, true));
      const { data } = await s('Page.captureScreenshot', params);
      if (drawn) await evaluate(drawKeyboard, false);
      writeFileSync(path, Buffer.from(data, 'base64'));
      return path;
    },
    /** A finger tap at the element's centre (touch events, then the synthetic click, as on a phone). */
    async tap(sel) {
      const { x, y } = await center(sel);
      await touch('touchStart', [{ x, y }]);
      await touch('touchEnd', []);
      await sleep(150);
    },
    async click(sel) {
      const { x, y } = await center(sel);
      for (const type of ['mousePressed', 'mouseReleased']) await s('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
      await sleep(150);
    },
    /** Type into the focused element as the keyboard would (input events fire). */
    async type(text) { await s('Input.insertText', { text }); },
    async press(key) {
      const codes = { Enter: 13, Escape: 27, Backspace: 8, Tab: 9 };
      for (const type of ['keyDown', 'keyUp']) await s('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode: codes[key] ?? 0, ...(key === 'Enter' && type === 'keyDown' ? { text: '\r' } : {}) });
    },
    /**
     * Drag a finger from (x, y0) to (x, y1). The page really scrolls (y1 < y0 scrolls down) and touchmove handlers
     * see it, as for pull-to-refresh or swipe-to-dismiss. (Input.synthesizeScrollGesture does nothing headless.)
     */
    async swipe(x, y0, y1, steps = 12) {
      await touch('touchStart', [{ x, y: y0 }]);
      for (let i = 1; i <= steps; i++) { await touch('touchMove', [{ x, y: y0 + ((y1 - y0) * i) / steps }]); await sleep(16); }
      await touch('touchEnd', []);
      await sleep(400);
    },
    /**
     * Focus a field with a tap, raise the simulated keyboard (visualViewport shrinks by height, the layout viewport
     * stays), bring the field above it as iOS does (scroll the page, else pan the visual viewport: offsetTop), and
     * report what is visible. A shot taken while it is up draws the keyboard and marks what a pan put above the screen.
     */
    async keyboard(sel, height = landscape ? d.kbLand ?? 200 : d.kb ?? 336) {
      if (!kb) throw new Error('Open the page with keyboard: true to simulate the iOS keyboard');
      await page.tap(sel);
      await sleep(300);
      await evaluate((h) => window.__kb(h), height);
      await sleep(400);
      return evaluate(keyboardReport, true);
    },
    /** Pan the visual viewport to px (iOS pans when it cannot scroll the page): offsetTop changes, scroll fires. */
    async pan(px) { await evaluate((y) => window.__kb(undefined, y), px); await sleep(300); return evaluate(keyboardReport, false); },
    /** What is visible now, as keyboard() reports it, without moving anything. */
    kbReport: () => evaluate(keyboardReport, false),
    async hideKeyboard() { await evaluate(() => { window.__kb(0, 0); document.activeElement?.blur(); }); await sleep(300); },
    /** Turn the device: width and height swap; a raised keyboard takes its height for the new orientation. */
    async rotate() {
      landscape = !landscape;
      const [w, h] = landscape ? [d.height, d.width] : [d.width, d.height];
      await s('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: d.dpr, mobile: d.mobile, screenWidth: w, screenHeight: h, screenOrientation: landscape ? { type: 'landscapePrimary', angle: 90 } : { type: 'portraitPrimary', angle: 0 } });
      if (kb) await evaluate((k) => window.__kbh && window.__kb(k, 0), landscape ? d.kbLand ?? 200 : d.kb ?? 336);
      await sleep(500);
    },
    /** Slow the CPU by this factor (4 is a mid-range phone, as Lighthouse uses); 1 turns it off. */
    async throttle(rate) { await s('Emulation.setCPUThrottlingRate', { rate }); },
    /**
     * Time an interaction. Arms a probe in the page, runs input() (taps, drags, typing), and resolves to
     * { feedback, settled, how } in ms from the first touch/pointer event: feedback is the first frame in which the DOM
     * changed, the page scrolled, or the touched control's look changed (how 'dom' or 'pressed'); settled is the first
     * frame in which settled() (run in the page: its source is sent, so no closures) is true. Either is null if it did
     * not happen within timeout ms.
     */
    async timed(input, settled, { timeout = 8000 } = {}) {
      await evaluate(armProbe, settled ? String(settled) : null, timeout);
      await input();
      const end = Date.now() + timeout + 1000;
      let r = null;
      while (Date.now() < end && !(r = await evaluate(() => (window.__probe?.done ? window.__probe.result : null)))) await sleep(50);
      return r ?? (await evaluate(() => window.__probe.result));
    },
    /** Layout problems a phone shows: horizontal overflow, inputs under 16 px (iOS zooms), small tap targets, fixed layers. */
    audit: () => evaluate(audit),
    /** Bring this tab to the front: the others become hidden (visibilitychange), this one visible and focused. */
    async front() { await s('Page.bringToFront'); await sleep(300); },
    /** The browser's Back button (a page kept in the back/forward cache comes back with pageshow persisted). */
    async back(wait = 1200) {
      const h = await s('Page.getNavigationHistory');
      if (h.currentIndex > 0) await s('Page.navigateToHistoryEntry', { entryId: h.entries[h.currentIndex - 1].id });
      await sleep(wait);
    },
    async close() { off(); await browser.send('Target.closeTarget', { targetId }).catch(() => {}); },
  };
  return page;
}

/**
 * Runs in the page before its scripts: a visualViewport whose height shrinks like the iOS keyboard's, and whose
 * offsetTop can be panned as iOS pans it to bring a field above the keyboard when the page itself cannot scroll.
 * Chromium does not move the picture for a pan: shots mark the part above the visible band instead (drawKeyboard).
 */
function fakeKeyboard() {
  const real = window.visualViewport;
  if (!real) return;
  const et = new EventTarget();
  let kbh = 0;
  let pan = 0;
  const fake = {
    get height() { return real.height - kbh; }, get width() { return real.width; },
    get offsetTop() { return real.offsetTop + pan; }, get offsetLeft() { return real.offsetLeft; },
    get pageTop() { return real.pageTop + pan; }, get pageLeft() { return real.pageLeft; }, get scale() { return real.scale; },
    addEventListener: (...a) => et.addEventListener(...a), removeEventListener: (...a) => et.removeEventListener(...a),
    dispatchEvent: (e) => et.dispatchEvent(e),
  };
  real.addEventListener('resize', () => et.dispatchEvent(new Event('resize')));
  real.addEventListener('scroll', () => et.dispatchEvent(new Event('scroll')));
  Object.defineProperty(window, 'visualViewport', { get: () => fake });
  // h: the keyboard's height, p: the pan (either undefined keeps it). A pan never exceeds the keyboard.
  window.__kb = (h, p) => {
    if (h !== undefined) kbh = h;
    if (p !== undefined) pan = p;
    pan = Math.max(0, Math.min(pan, kbh));
    window.__kbh = kbh;
    et.dispatchEvent(new Event('resize'));
    et.dispatchEvent(new Event('scroll'));
  };
}

/** While the simulated keyboard is up: draw it over the band it covers and mark what a pan put above the screen. */
function drawKeyboard(on) {
  document.getElementById('__huc_kb')?.remove();
  const vv = window.visualViewport;
  if (!on || !window.__kbh) return false;
  const top = vv.offsetTop;
  const end = top + vv.height;
  const el = document.createElement('div');
  el.id = '__huc_kb';
  el.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none;font:600 15px system-ui;';
  el.innerHTML =
    (top > 0 ? `<div style="position:absolute;left:0;right:0;top:0;height:${top}px;background:repeating-linear-gradient(45deg,rgba(255,80,80,.55) 0 8px,rgba(0,0,0,.55) 8px 16px);color:#fff;display:flex;align-items:center;justify-content:center">above the screen (iOS panned ${Math.round(top)} px)</div>` : '') +
    `<div style="position:absolute;left:0;right:0;top:${end}px;bottom:0;background:#3a3a3c;color:#ddd;display:flex;justify-content:center;padding-top:16px;border-top:1px solid #555">keyboard</div>`;
  document.documentElement.appendChild(el);
  return true;
}

/**
 * What is visible with the keyboard up, in the band [offsetTop, offsetTop + height]. raise (keyboard() only): first
 * bring the focused field into the band as iOS does: scroll the page, and where that cannot, pan the visual viewport.
 */
function keyboardReport(raise) {
  const el = document.activeElement;
  const vv = window.visualViewport;
  let r = el.getBoundingClientRect();
  if (raise && r.bottom > vv.offsetTop + vv.height - 8) {
    scrollBy(0, r.bottom - (vv.offsetTop + vv.height) + 16);
    r = el.getBoundingClientRect();
    const need = r.bottom - (vv.offsetTop + vv.height) + 16;
    if (need > 0) window.__kb(undefined, vv.offsetTop + need);
    r = el.getBoundingClientRect();
  }
  const band = [Math.round(vv.offsetTop), Math.round(vv.offsetTop + vv.height)];
  const inBand = (b) => b.top >= band[0] - 0.5 && b.bottom <= band[1] + 0.5;
  const form = el.closest('form') || el.parentElement;
  const send = [...(form?.querySelectorAll('button') ?? [])].pop();
  const sr = send?.getBoundingClientRect();
  const at = (x, y) => { const e = document.elementFromPoint(x, y); return e ? `${e.tagName.toLowerCase()}.${[...e.classList].join('.')}` : null; };
  return {
    visibleBand: band, pan: band[0], scrollY, field: [Math.round(r.top), Math.round(r.bottom)], fieldVisible: inBand(r),
    fieldFontPx: parseFloat(getComputedStyle(el).fontSize), sendButton: sr ? { top: Math.round(sr.top), bottom: Math.round(sr.bottom), visible: inBand(sr), label: send.textContent.trim() || send.getAttribute('aria-label') } : null,
    coveredBy: at(r.left + 10, (r.top + r.bottom) / 2), active: `${el.tagName.toLowerCase()}.${[...el.classList].join('.')}`,
  };
}

function audit() {
  const vw = innerWidth;
  const vis = (el) => { const s = getComputedStyle(el); return s.visibility !== 'hidden' && s.display !== 'none' && el.getClientRects().length; };
  const tag = (el) => `${el.tagName.toLowerCase()}${el.classList.length ? '.' + [...el.classList].join('.') : ''}`;
  const out = { viewport: [innerWidth, innerHeight], scrollWidth: document.documentElement.scrollWidth, docHeight: document.documentElement.scrollHeight };
  out.horizontalOverflow = out.scrollWidth > vw + 1;
  out.wide = [];
  for (const el of document.querySelectorAll('body *')) {
    const r = el.getBoundingClientRect();
    if (!r.width || (r.right <= vw + 1 && r.left >= -1) || !vis(el)) continue;
    let p = el.parentElement, clipped = false;
    while (p && p !== document.body) {
      if (/(auto|scroll|hidden|clip)/.test(getComputedStyle(p).overflowX)) { const pr = p.getBoundingClientRect(); if (pr.right <= vw + 1 && pr.left >= -1) { clipped = true; break; } }
      p = p.parentElement;
    }
    if (!clipped) out.wide.push(`${tag(el)} [${Math.round(r.left)},${Math.round(r.right)}]`);
  }
  out.wide = out.wide.slice(0, 12);
  out.smallInputs = [...document.querySelectorAll('input:not([type=checkbox]):not([type=radio]):not([type=file]):not([type=range]):not([type=hidden]), textarea, select, [contenteditable=true]')]
    .filter(vis).map((el) => [el, parseFloat(getComputedStyle(el).fontSize)]).filter(([, f]) => f < 16).map(([el, f]) => `${tag(el)} ${f}px`);
  const taps = [...document.querySelectorAll('a[href], button, [role=button], input[type=checkbox], input[type=radio], select, summary, label[for]')].filter(vis);
  out.smallTaps = taps.map((el) => [el, el.getBoundingClientRect()]).filter(([, r]) => r.width > 0 && (r.height < 32 || r.width < 32))
    .map(([el, r]) => `${tag(el)} "${(el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 24)}" ${Math.round(r.width)}x${Math.round(r.height)}`).slice(0, 30);
  out.tapTargets = taps.length;
  // Text cut off without an ellipsis: content wider (or taller) than its box where the box hides the rest.
  const fixedAncestor = (el) => { for (let p = el; p && p !== document.body; p = p.parentElement) { const pos = getComputedStyle(p).position; if (pos === 'fixed' || pos === 'sticky') return true; } return false; };
  // Text in a closed <details> (other than its summary) is not drawn, though it keeps a layout box.
  const closedAway = (el) => { const d = el.closest('details:not([open])'); return !!d && !el.closest('summary'); };
  const textEls = [...document.querySelectorAll('body *')].filter((el) => vis(el) && !closedAway(el) && [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()));
  out.clipped = textEls.filter((el) => {
    if (el.getBoundingClientRect().width <= 1) return false; // screen-reader-only text
    const s = getComputedStyle(el);
    if (!/(hidden|clip)/.test(s.overflowX + s.overflowY)) return false;
    // A box that fades its content out (a mask) cuts it on purpose.
    if ((s.maskImage && s.maskImage !== 'none') || (s.webkitMaskImage && s.webkitMaskImage !== 'none')) return false;
    const cutX = el.scrollWidth > el.clientWidth + 1 && s.textOverflow !== 'ellipsis' && /(hidden|clip)/.test(s.overflowX);
    // A line clamp ends with an ellipsis: not a cut.
    const clamp = parseInt(s.webkitLineClamp || s.lineClamp || '0') || 0;
    const cutY = el.scrollHeight > el.clientHeight + 2 && /(hidden|clip)/.test(s.overflowY) && !(clamp > 0);
    return cutX || cutY;
  }).map((el) => `${tag(el)} "${el.textContent.trim().slice(0, 30)}"`).slice(0, 12);
  // Text boxes drawn over each other (in the page's own flow, not a sticky bar or sheet over the page): each element's own
  // text, cut to what its scrolling or clipping ancestors let show; screen-reader-only text (1 px boxes) left out.
  const shown = (el, r) => {
    let x0 = r.left, x1 = r.right, y0 = r.top, y1 = r.bottom;
    // The element itself too: a line clamp hides its own extra lines.
    for (let p = el; p && p !== document.body; p = p.parentElement) {
      const ps = getComputedStyle(p);
      if (/(auto|scroll|hidden|clip)/.test(ps.overflowX + ps.overflowY)) {
        const pr = p.getBoundingClientRect();
        x0 = Math.max(x0, pr.left); x1 = Math.min(x1, pr.right); y0 = Math.max(y0, pr.top); y1 = Math.min(y1, pr.bottom);
      }
    }
    return x1 - x0 > 2 && y1 - y0 > 2 ? { left: x0, right: x1, top: y0, bottom: y1 } : null;
  };
  const boxes = [];
  for (const el of textEls) {
    if (fixedAncestor(el) || el.getBoundingClientRect().width <= 1) continue;
    for (const n of el.childNodes) {
      if (n.nodeType !== 3 || !n.textContent.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      for (const r of range.getClientRects()) { const v = shown(el, r); if (v) boxes.push([el, v]); }
    }
  }
  out.overlaps = [];
  for (let i = 0; i < boxes.length && out.overlaps.length < 10; i++) {
    const [a, ra] = boxes[i];
    for (let j = i + 1; j < boxes.length; j++) {
      const [b, rb] = boxes[j];
      if (a.contains(b) || b.contains(a)) continue;
      const w = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left);
      const h = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
      // Lines that only touch (a tight line height) are not an overlap: a third of the smaller line at least.
      if (w > 4 && h > Math.max(4, Math.min(ra.bottom - ra.top, rb.bottom - rb.top) / 3)) { out.overlaps.push(`${tag(a)} "${a.textContent.trim().slice(0, 20)}" × ${tag(b)} "${b.textContent.trim().slice(0, 20)}"`); break; }
    }
  }
  out.fixedLayers = [...document.querySelectorAll('body *')].filter((el) => { const p = getComputedStyle(el).position; return (p === 'fixed' || p === 'sticky') && vis(el); })
    .map((el) => { const r = el.getBoundingClientRect(); return `${getComputedStyle(el).position} ${tag(el)} y=${Math.round(r.top)}..${Math.round(r.bottom)}`; });
  return out;
}

/** In the page: watch for the first frame of visible feedback after a touch, and for settled(). See page.timed(). */
function armProbe(settledSrc, timeout) {
  const settled = settledSrc ? new Function(`return (${settledSrc})()`) : null;
  const P = (window.__probe = { done: false, result: { feedback: null, settled: null, how: null } });
  let t0 = null;
  let target = null;
  let base = '';
  let changed = false;
  const look = (el) => {
    const c = getComputedStyle(el);
    return [c.backgroundColor, c.color, c.transform, c.scale, c.opacity, c.boxShadow, c.filter, c.borderColor].join('|');
  };
  const start = (e) => {
    if (t0 !== null) return;
    t0 = performance.now();
    const el = e.target instanceof Element ? e.target : null;
    target = el?.closest('button, a, [role=button], [role=tab], summary, label') ?? el;
    base = target ? look(target) : '';
  };
  const evs = ['touchstart', 'pointerdown', 'mousedown'];
  for (const ev of evs) addEventListener(ev, start, true);
  const touched = () => t0 !== null && (changed = true);
  const mo = new MutationObserver(touched);
  mo.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
  addEventListener('scroll', touched, true);
  const finish = () => {
    mo.disconnect();
    for (const ev of evs) removeEventListener(ev, start, true);
    removeEventListener('scroll', touched, true);
    P.done = true;
  };
  const frame = () => {
    const now = performance.now();
    if (t0 !== null) {
      const r = P.result;
      if (r.feedback === null) {
        if (changed) Object.assign(r, { feedback: Math.round(now - t0), how: 'dom' });
        else if (target?.isConnected && look(target) !== base) Object.assign(r, { feedback: Math.round(now - t0), how: 'pressed' });
      }
      if (r.settled === null && settled) {
        try {
          if (settled()) r.settled = Math.round(now - t0);
        } catch { /* not there yet */ }
      }
      if ((r.feedback !== null && (r.settled !== null || !settled)) || now - t0 > timeout) return finish();
    }
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}
