import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { OAuth2Client } from 'google-auth-library';
import auth from '../api/auth.mjs';
import { sessionEmail } from '../lib/auth.mjs';

const host = 'portal.example.test';
const clientId = 'test-client.apps.googleusercontent.com';
const account = 'portal.test+fixture@gmail.com';
const email2 = 'portal.test+second@gmail.com';
const credential = 'mock-credential';
const claims = { sub: 'synthetic-id', aud: clientId, email: account, email_verified: true };
const post = {
  method: 'POST',
  headers: { cookie: 'g_csrf_token=example', 'content-type': 'application/x-www-form-urlencoded' },
  body: { credential, g_csrf_token: 'example' }
};

const keys = ['GOOGLE_CLIENT_ID', 'SESSION_SECRET', 'ALLOWED_EMAILS'];
const saved = keys.map(key => [key, process.env[key]]);
beforeEach(() => {
  process.env.GOOGLE_CLIENT_ID = clientId;
  process.env.SESSION_SECRET = randomBytes(32).toString('base64');
  process.env.ALLOWED_EMAILS = account.toUpperCase() + ', ' + email2;
});
afterEach(() => {
  for (const [k, v] of saved) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

async function request(req = {}) {
  const headers = {};
  const res = {
    setHeader(key, value) { headers[key.toLowerCase()] = value; },
    end(value) { this.body = value ? JSON.parse(value) : undefined; }
  };
  await auth({ method: 'GET', url: '/api/auth', headers: {}, ...req }, res);
  assert.match(headers['cache-control'], /no-store/);
  return { status: res.statusCode, headers, body: res.body };
}

function mockGoogle(t, payload = claims) {
  return t.mock.method(OAuth2Client.prototype, 'verifyIdToken', async () => ({ getPayload: () => payload }));
}

test('configuration fails closed and never sends the allowlist or key', async t => {
  const mock = mockGoogle(t);
  assert.deepEqual((await request()).body, { configured: true, authenticated: false, clientId });
  for (const key of keys) {
    const original = process.env[key];
    delete process.env[key];
    assert.deepEqual((await request()).body, { configured: false, authenticated: false });
    assert.equal((await request(post)).headers['set-cookie'], undefined);
    process.env[key] = original;
  }
  process.env.SESSION_SECRET = 'short';
  assert.equal((await request()).body.configured, false);
  assert.equal(mock.mock.callCount(), 0);
});

test('rejects missing, duplicate, malformed and mismatched CSRF before contacting Google', async t => {
  const verifier = mockGoogle(t);
  for (const cookie of ['', 'g_csrf_token=other', 'g_csrf_token=%ff', 'g_csrf_token=example; g_csrf_token=example']) {
    const res = await request({ ...post, headers: { ...post.headers, cookie } });
    assert.equal(res.headers.location, '/?auth=denied');
    assert.equal(res.headers['set-cookie'], undefined);
  }
  for (const body of [null, { credential }, { ...post.body, g_csrf_token: ['example'] }]) {
    assert.equal((await request({ ...post, body })).headers['set-cookie'], undefined);
  }
  assert.equal(verifier.mock.callCount(), 0);
});

test('only an exact verified Gmail account with the requested audience can sign in', async t => {
  for (const wrong of [
    { email: 'portal.test@gmail.com' }, { email: 'portaltest+fixture@gmail.com' },
    { email: account + '.example.test' }, { email_verified: false }, { email_verified: 'true' },
    { sub: '' }, { aud: 'other-client' }
  ]) {
    const mock = mockGoogle(t, { ...claims, ...wrong });
    const res = await request(post);
    mock.mock.restore();
    assert.equal(res.headers.location, '/?auth=denied');
    assert.equal(res.headers['set-cookie'], undefined);
  }
  process.env.ALLOWED_EMAILS = 'non-gmail@example.test';
  assert.equal((await request()).body.configured, false);
});

test('credential errors do not leak Google errors or tokens', async t => {
  t.mock.method(OAuth2Client.prototype, 'verifyIdToken', async () => { throw new Error(credential); });
  const result = await request(post);
  assert.equal(result.headers.location, '/?auth=denied');
  assert.equal(result.headers['set-cookie'], undefined);
  assert.equal(JSON.stringify(result).includes(credential), false);
});

test('signed sessions survive redirects, reject modification, expire and honor allowlist removal', async t => {
  const verifier = mockGoogle(t);
  const res = await request({ ...post, body: new URLSearchParams(post.body).toString() });
  assert.deepEqual(verifier.mock.calls[0].arguments, [{ idToken: credential, audience: clientId }]);
  assert.equal(res.status, 303);
  assert.equal(res.headers.location, '/');
  const setCookie = res.headers['set-cookie'];
  assert.match(setCookie, /^__Host-portal=.+; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=28800$/);
  const cookie = setCookie.split(';')[0];
  const req = { headers: { cookie } };
  assert.deepEqual((await request(req)).body, { authenticated: true, configured: true, email: account });
  assert.equal(await sessionEmail({ headers: { cookie: cookie + 'a' } }), null);
  assert.equal(await sessionEmail({ headers: { cookie: cookie + '; ' + cookie } }), null);
  process.env.ALLOWED_EMAILS = email2;
  assert.equal(await sessionEmail(req), null);
  process.env.ALLOWED_EMAILS = account;
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 9 * 3600 * 1000 });
  assert.equal(await sessionEmail(req), null);
});

test('logout is a same-origin POST and removes the host-only cookie', async () => {
  const url = '/api/auth?logout=1';
  assert.equal((await request({ url })).headers['set-cookie'], undefined);
  for (const origin of [undefined, 'null', 'https://other.example.test', 'http://' + host]) {
    const res = await request({ method: 'POST', url, headers: { origin, host } });
    assert.equal(res.status, 403);
    assert.equal(res.headers['set-cookie'], undefined);
  }
  const res = await request({ method: 'POST', url, headers: { host, origin: 'https://' + host } });
  assert.equal(res.status, 200);
  assert.match(res.headers['set-cookie'], /^__Host-portal=; .*Max-Age=0$/);
  assert.equal((await request({ method: 'DELETE' })).status, 405);
});
