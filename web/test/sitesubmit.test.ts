import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ARM_MS, SUBMIT_LIMITS, fromSiteFrame, parseSubmit, sendArmed } from '../src/sitesubmit.ts';

// A published site's Send (web/src/siteviewer.tsx): only the site's own sandboxed frame is heard, and what it sends is
// checked before the user is asked.

test('a message from any other frame or window is ignored', () => {
  const site = {};
  const frame = { contentWindow: site };
  assert.equal(fromSiteFrame({ source: site, origin: 'null' }, frame), true);
  // Another frame (another site, another preview's frame), the parent window, a popup, nothing at all.
  for (const source of [{}, globalThis, null, undefined]) assert.equal(fromSiteFrame({ source, origin: 'null' }, frame), false);
  // The right window but not the opaque origin a sandboxed site has: Helm's own origin or any other.
  for (const origin of ['https://helm.example', 'http://localhost:8080', '']) assert.equal(fromSiteFrame({ source: site, origin }, frame), false);
  // The frame is gone or not loaded yet.
  assert.equal(fromSiteFrame({ source: site, origin: 'null' }, null), false);
  assert.equal(fromSiteFrame({ source: null, origin: 'null' }, { contentWindow: null }), false);
});

test('a submit becomes files; limits and odd types refused with the id', () => {
  const ok = parseSubmit({ helm: 'submit', id: 'r1', title: ' Review ', text: 'Too short', files: [{ name: 'a.png', type: 'image/png', bytes: new Uint8Array([1, 2, 3]) }, { name: 'n.txt', type: 'text/plain', bytes: new ArrayBuffer(5) }, { name: 'b.json', bytes: new Blob(['{}']) }] });
  assert.ok('ok' in ok);
  assert.equal(ok.ok.title, 'Review');
  assert.deepEqual(ok.ok.files.map((f) => [f.name, f.size]), [['a.png', 3], ['n.txt', 5], ['b.json', 2]]);

  const err = (d: unknown) => {
    const r = parseSubmit(d);
    return 'error' in r ? r : assert.fail('expected a refusal');
  };
  assert.deepEqual(err({ id: 'x' }), { id: 'x', error: 'nothing to send' });
  assert.match(err({ id: 2, files: Array.from({ length: SUBMIT_LIMITS.files + 1 }, () => ({ name: 'a.txt', bytes: 'a' })) }).error, /at most 20 files/);
  assert.match(err({ files: [{ name: 'a.bin', bytes: new ArrayBuffer(SUBMIT_LIMITS.bytes) }, { name: 'b.bin', bytes: new ArrayBuffer(1) }] }).error, /25 MB/);
  assert.match(err({ files: [{ name: 'page.html', bytes: 'x' }] }).error, /not an ordinary file type/);
  assert.match(err({ files: [{ name: 'pic', type: 'image/svg+xml', bytes: 'x' }] }).error, /not an ordinary file type/);
  assert.match(err({ files: [{ name: 'a.png', bytes: 42 }] }).error, /bytes must be/);
  assert.match(err({ files: 'nope' }).error, /must be a list/);
  assert.equal(err({ id: 'x', text: 'y'.repeat(SUBMIT_LIMITS.text + 1) }).id, 'x');
});

test('Send is not armed for 700 ms after the sheet opens (no tap-through)', () => {
  assert.equal(ARM_MS, 700);
  const opened = 10_000;
  for (const after of [0, 1, 300, 699]) assert.equal(sendArmed(opened, opened + after), false, String(after));
  for (const after of [700, 701, 5000]) assert.equal(sendArmed(opened, opened + after), true, String(after));
  // A clock that went back never arms early.
  assert.equal(sendArmed(opened, opened - 1000), false);
});
