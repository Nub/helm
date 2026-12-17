import './testenv.ts';
// Who gets in (api.ts guard, lan.ts): without a sign-in gate the passphrase works as it always has; with one
// (HELM_TRUST_PROXY_SIGNIN) there is no passphrase, and only the gate and the local network get in.
// `node --test server/api.test.ts`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';

const { config } = await import('./config.ts');
const { registerApi } = await import('./api.ts');

const app = Fastify();
registerApi(app);
await app.ready();

const host = `localhost:${config.port}`;
const internet = { remoteAddress: '203.0.113.9' };
const lan = { remoteAddress: '192.168.1.20', headers: { host } };
const gate = { remoteAddress: '127.0.0.1', headers: { host: 'helm.example.com', 'x-helm-signed-in': '1', 'x-real-ip': '203.0.113.9', 'x-forwarded-proto': 'https' } };

async function get(url: string, o: { remoteAddress: string; headers?: Record<string, string> }) {
  return app.inject({ method: 'GET', url, remoteAddress: o.remoteAddress, headers: o.headers });
}
async function login(token: string, remoteAddress = internet.remoteAddress) {
  return app.inject({ method: 'POST', url: '/api/login', remoteAddress, payload: { token } });
}
function mode(gateName: string, lanNoLogin: boolean) {
  config.trustProxySignIn = gateName;
  config.lanNoLogin = lanNoLogin;
}

test('without a gate: the passphrase works as before, and nothing else gets in from the internet', async () => {
  mode('', false);
  assert.equal((await get('/api/projects', internet)).statusCode, 401);
  assert.equal((await login('wrong')).statusCode, 401);
  const ok = await login(config.token);
  assert.equal(ok.statusCode, 200);
  const cookie = String(ok.headers['set-cookie']).split(';')[0];
  assert.equal((await get('/api/projects', { ...internet, headers: { cookie } })).statusCode, 200);
  const s = (await get('/api/session', { ...internet, headers: { cookie } })).json();
  assert.equal(s.via, 'cookie');
  assert.equal(s.gate, null);
  assert.equal((await get('/api/session', internet)).json().gate, null);
  // X-Helm-Signed-In means nothing without a gate.
  assert.equal((await get('/api/projects', gate)).statusCode, 401);
});

test('with a gate: no passphrase route, a cookie from before is refused, the gate and the LAN get in', async () => {
  mode('', false);
  const cookie = String((await login(config.token)).headers['set-cookie']).split(';')[0];
  mode('docs.example.com', true);

  const l = await login(config.token);
  assert.equal(l.statusCode, 404, 'no passphrase login with a gate set');
  assert.equal(l.headers['set-cookie'], undefined);
  assert.equal((await login(config.token, '127.0.0.1')).statusCode, 404);
  assert.equal((await get('/api/projects', { ...internet, headers: { cookie } })).statusCode, 401, 'an old passphrase cookie no longer works');
  assert.equal((await get('/api/projects', internet)).statusCode, 401);
  assert.equal((await get('/artifacts/x', internet)).statusCode, 401);

  const s = (await get('/api/session', { ...internet, headers: { cookie } })).json();
  assert.equal(s.authed, false);
  assert.equal(s.gate, 'docs.example.com');

  assert.equal((await get('/api/projects', gate)).statusCode, 200);
  assert.equal((await get('/api/session', gate)).json().via, 'sso');
  assert.equal((await get('/api/projects', lan)).statusCode, 200);
  assert.equal((await get('/api/session', lan)).json().via, 'lan');

  // The gate's header is believed only from loopback; the LAN only when it is on.
  assert.equal((await get('/api/projects', { ...gate, remoteAddress: '192.168.1.20' })).statusCode, 401);
  mode('docs.example.com', false);
  assert.equal((await get('/api/projects', lan)).statusCode, 401);
  assert.equal((await get('/api/projects', gate)).statusCode, 200);

  mode('1', false);
  assert.equal((await get('/api/session', internet)).json().gate, 'the sign-in gate');

  // Turning the gate off brings the passphrase (and its cookies) back.
  mode('', false);
  assert.equal((await get('/api/projects', { ...internet, headers: { cookie } })).statusCode, 200);
  assert.equal((await login(config.token)).statusCode, 200);
});
