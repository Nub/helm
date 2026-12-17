import './testenv.ts';
// The two ways in without a passphrase (lan.ts), case by case. `node --test server/lan.test.ts`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideLan, decideProxySignIn } from './lan.ts';

const lan = { enabled: true, allowedHosts: new Set(['helm.local:8080']) };
const req = (peer: string, headers: Record<string, string>, method = 'GET') => ({ peer, method, headers });

test('sign-in gate: only X-Helm-Signed-In from loopback, and not cross-site', () => {
  const h = { host: 'helm.example.com', 'x-helm-signed-in': '1', 'x-real-ip': '203.0.113.9', 'x-forwarded-proto': 'https' };
  assert.equal(decideProxySignIn(req('127.0.0.1', h), false).ok, false, 'off');
  assert.deepEqual(decideProxySignIn(req('127.0.0.1', h), true), { ok: true, client: '203.0.113.9' });
  assert.equal(decideProxySignIn(req('::ffff:127.0.0.1', h), true).ok, true);
  assert.equal(decideProxySignIn(req('192.168.1.20', h), true).ok, false, 'header from a LAN peer');
  assert.equal(decideProxySignIn(req('127.0.0.1', { ...h, 'x-helm-signed-in': '0' }), true).ok, false);
  assert.equal(decideProxySignIn(req('127.0.0.1', { ...h, origin: 'https://evil.example.com' }, 'POST'), true).ok, false);
  assert.equal(decideProxySignIn(req('127.0.0.1', h, 'POST'), true).ok, false, 'a write without Origin');
  assert.equal(decideProxySignIn(req('127.0.0.1', { ...h, origin: 'https://helm.example.com' }, 'POST'), true).ok, true);
});

test('local network: private peer, own Host, not cross-site, not proxied from the internet', () => {
  assert.equal(decideLan(req('192.168.1.20', { host: 'helm.local:8080' }), { ...lan, enabled: false }).ok, false);
  assert.equal(decideLan(req('192.168.1.20', { host: 'helm.local:8080' }), lan).ok, true);
  assert.equal(decideLan(req('203.0.113.9', { host: 'helm.local:8080' }), lan).ok, false, 'internet peer');
  assert.equal(decideLan(req('192.168.1.20', { host: 'evil.example:8080' }), lan).ok, false, 'DNS rebinding');
  assert.equal(decideLan(req('192.168.1.20', { host: 'helm.local:8080', 'sec-fetch-site': 'cross-site' }), lan).ok, false);
  assert.equal(decideLan(req('127.0.0.1', { host: 'helm.local:8080', 'x-real-ip': '203.0.113.9' }), lan).ok, false, 'proxied internet visitor');
  assert.equal(decideLan(req('192.168.1.30', { host: 'helm.local:8080', 'x-real-ip': '192.168.1.20' }), lan).ok, false, 'forged forwarding');
});
