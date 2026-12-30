import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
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

const keys = ['VERCEL_ENV', 'ALLOWED_EMAILS_SHA256', 'GOOGLE_CLIENT_ID', 'SESSION_SECRET', 'ALLOWED_EMAILS'];
const saved = keys.map(key => [key, process.env[key]]);
beforeEach(t => {
  t.mock.method(console, 'warn', () => {});
  delete process.env.VERCEL_ENV;
  delete process.env.ALLOWED_EMAILS_SHA256;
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
  for (const key of keys.slice(2)) {
    const original = process.env[key];
    delete process.env[key];
    assert.deepEqual((await request()).body, { configured: false, authenticated: false });
    const denied = await request(post);
    assert.equal(denied.headers.location, '/?auth=configuration');
    assert.equal(denied.headers['set-cookie'], undefined);
    assert.equal((await request({ url: '/api/auth?start=1' })).headers['set-cookie'], undefined);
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
    assert.equal(res.headers.location, '/?auth=challenge');
    assert.equal(res.headers['set-cookie'], undefined);
  }
  for (const body of [null, { credential }, { ...post.body, g_csrf_token: ['example'] }]) {
    const res = await request({ ...post, body });
    assert.equal(res.headers.location, body ? '/?auth=challenge' : '/?auth=format');
    assert.equal(res.headers['set-cookie'], undefined);
  }
  assert.equal(verifier.mock.callCount(), 0);
});

test('rejects unapproved addresses, unverified profiles, missing subjects and wrong audiences', async t => {
  for (const wrong of [
    { email: 'portal.test@gmail.com' }, { email: 'portaltest+fixture@gmail.com' },
    { email: account + '.example.test' }, { email_verified: false }, { email_verified: 'true' },
    { sub: '' }, { aud: 'other-client' }
  ]) {
    const mock = mockGoogle(t, { ...claims, ...wrong });
    const res = await request(post);
    mock.mock.restore();
    assert.equal(res.headers.location, 'email' in wrong ? '/?auth=account' : '/?auth=verification');
    assert.equal(res.headers['set-cookie'], undefined);
  }
  for (const invalid of ['*@example.test', '@example.test', 'x@y@z.test', 'user@invalid', 'a@example..test']) {
    process.env.ALLOWED_EMAILS = invalid;
    assert.equal((await request()).body.configured, false);
  }
});

test('only the configured Workspace mailbox in the verified hosted domain is admitted', async t => {
  const company = 'portal.person@company.example';
  const hd = 'company.example';
  const approved = [company, 'other.person@gmail.com'];
  process.env.VERCEL_ENV = 'production';
  process.env.ALLOWED_EMAILS = approved.join(',');
  process.env.ALLOWED_EMAILS_SHA256 = createHash('sha256').update([...approved].sort().join(',')).digest('hex');
  for (const profile of [{ email:company.toUpperCase(), hd }, { email:approved[1] }]) {
    const { nonce, submit } = await beginPopup();
    const verifier = mockGoogle(t, { ...claims, nonce, ...profile });
    const result = await submit();
    verifier.mock.restore();
    assert.equal(result.status, 200);
    const cookie = result.headers['set-cookie'][0].split(';')[0];
    assert.equal(await sessionEmail({ headers:{cookie} }), profile.email.toLowerCase());
  }
  for (const email of ['portal.person@gmail.com', 'portalperson@gmail.com', 'portal.person@googlemail.com',
    'portalperson@company.example', 'portal.person+extra@company.example', 'unrelated@company.example',
    'portal.person@company.example.invalid']) {
    const { nonce, submit } = await beginPopup();
    const verifier = mockGoogle(t, { ...claims, nonce, email, hd });
    checkFailure(await submit(), 'account', 403, email);
    verifier.mock.restore();
  }
  for (const change of [{hd:undefined}, {hd:'other.example'}, {hd:true}, {email_verified:false}]) {
    const { nonce, submit } = await beginPopup();
    const verifier = mockGoogle(t, { ...claims, nonce, email:company, hd, ...change });
    checkFailure(await submit(), 'verification', 401);
    verifier.mock.restore();
  }
});

test('credential errors do not leak Google errors or tokens', async t => {
  t.mock.method(OAuth2Client.prototype, 'verifyIdToken', async () => { throw new Error(credential); });
  const result = await request(post);
  assert.equal(result.headers.location, '/?auth=verification');
  assert.equal(result.headers['set-cookie'], undefined);
  assert.equal(JSON.stringify(result).includes(credential), false);
  assert.deepEqual(console.warn.mock.calls.map(call => call.arguments), [['portal_login_failure', 'verification']]);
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

async function beginPopup() {
  const started = await request({ url: '/api/auth?start=1' });
  assert.equal(started.status, 200);
  const nonce = started.body.nonce;
  assert.match(nonce, /^[A-Za-z0-9_-]{43}$/);
  const cookie = '__Host-portal-login=' + nonce;
  assert.equal(started.headers['set-cookie'], cookie + '; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=600');
  const headers = {
    host, origin: 'https://' + host, 'content-type': 'application/json; charset=utf-8',
    'x-login-nonce': nonce, cookie
  };
  return {
    nonce, headers,
    submit: (changes = {}, body = JSON.stringify({ credential })) => request({
      method: 'POST', url: '/api/auth?popup=1', headers: { ...headers, ...changes }, body
    })
  };
}

function checkFailure(result, code, status = 403, selectedEmail) {
  assert.equal(result.status, status);
  assert.deepEqual(result.body, selectedEmail ? { error:code, selectedEmail } : {error:code});
  assert.equal(result.headers['set-cookie'], undefined);
  assert.equal(result.headers.location, undefined);
}

test('popup binds a Google ID token to the browser challenge and clears it on success', async t => {
  const { nonce, headers, submit } = await beginPopup();
  const verifier = mockGoogle(t, { ...claims, nonce });
  const secondTab = await request({ url: '/api/auth?start=1', headers: { cookie: headers.cookie } });
  assert.equal(secondTab.body.nonce, nonce);
  assert.notEqual((await beginPopup()).nonce, nonce);
  const result = await submit();
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { authenticated: true });
  assert.equal(result.headers.location, undefined);
  assert.deepEqual(verifier.mock.calls[0].arguments, [{ idToken: credential, audience: clientId }]);
  const [session, cleared] = result.headers['set-cookie'];
  assert.match(session, /^__Host-portal=.+; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=28800$/);
  assert.equal(cleared, '__Host-portal-login=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0');
  const loggedIn = await request({ url: '/api/auth?start=1', headers: { cookie: session.split(';')[0] } });
  assert.deepEqual(loggedIn.body, { configured: true, authenticated: true, email: account });
  assert.equal(loggedIn.headers['set-cookie'], undefined);
  assert.equal(JSON.stringify(result).includes(credential), false);
});

test('popup checks origin, method payload type, cookie and header before Google verification', async t => {
  const { nonce, headers, submit } = await beginPopup();
  const verifier = mockGoogle(t, { ...claims, nonce });
  for (const change of [
    { host: undefined }, { origin: undefined }, { origin: 'null' },
    { origin: 'http://' + host }, { origin: 'https://' + host + '.example.test' }
  ]) checkFailure(await submit(change), 'origin');
  for (const change of [
    { cookie: undefined }, { cookie: '__Host-portal-login=bad' },
    { cookie: headers.cookie + '; ' + headers.cookie },
    { cookie: 'g_csrf_token=' + nonce },
    { 'x-login-nonce': undefined }, { 'x-login-nonce': [nonce] },
    { 'x-login-nonce': randomBytes(32).toString('base64url') }
  ]) checkFailure(await submit(change), 'challenge');
  checkFailure(await submit({ 'content-type': 'application/x-www-form-urlencoded' }), 'format', 400);
  for (const invalid of ['{', null, {}, { credential: [] }, { credential: 'a'.repeat(16385) }]) {
    checkFailure(await submit({}, invalid), 'format', 400);
  }
  assert.equal(verifier.mock.callCount(), 0);
});

test('popup never accepts a missing or mismatched ID token nonce, unverified or disabled account', async t => {
  const { nonce, submit } = await beginPopup();
  for (const [changes, code, status] of [
    [{ nonce: undefined }, 'challenge', 403], [{ nonce: 'wrong' }, 'challenge', 403],
    [{ email_verified: false }, 'verification', 401], [{ aud: 'other' }, 'verification', 401],
    [{ email: 'portal.test+disabled@gmail.com' }, 'account', 403]
  ]) {
    const mock = mockGoogle(t, { ...claims, nonce, ...changes });
    checkFailure(await submit(), code, status, code === 'account' ? changes.email : undefined);
    mock.mock.restore();
  }
  process.env.ALLOWED_EMAILS = email2;
  mockGoogle(t, { ...claims, nonce });
  checkFailure(await submit(), 'account', 403, account);
  assert.equal(JSON.stringify(console.warn.mock.calls.map(call => call.arguments)).includes(nonce), false);
});

test('verified consumer Gmail dot equivalents retain the returned address, including legacy Google Mail and excluding plus and other domains', async t => {
  const { nonce, submit } = await beginPopup();
  process.env.ALLOWED_EMAILS = 'Synthetic.Portal.Fixture@gmail.com';
  for (const email of ['syntheticportalfixture@gmail.com', 'synthetic.portal.fixture@gmail.com', 'synthetic.portal.fixture@googlemail.com']) {
    const mock = mockGoogle(t, { ...claims, nonce, email });
    const result = await submit({}, { credential });
    assert.equal(result.status, 200);
    const cookie = result.headers['set-cookie'][0].split(';')[0];
    process.env.ALLOWED_EMAILS = 'syntheticportalfixture@gmail.com';
    assert.equal(await sessionEmail({ headers: { cookie } }), email);
    mock.mock.restore();
  }
  for (const email of ['syntheticportalfixture+alias@gmail.com', 'syntheticportalfixture@googlemail.com.example.test',
                       'syntheticportalfixture@example.test', 'syntheticportalfixture2@gmail.com']) {
    const mock = mockGoogle(t, { ...claims, nonce, email });
    checkFailure(await submit(), 'account', 403, email);
    mock.mock.restore();
  }
});

test('popup failure emits only fixed diagnostics even when verifier throws sensitive content', async t => {
  const { nonce, submit } = await beginPopup();
  t.mock.method(OAuth2Client.prototype, 'verifyIdToken', async () => {
    throw new Error([credential, account, nonce, process.env.SESSION_SECRET].join(' '));
  });
  const result = await submit();
  checkFailure(result, 'verification', 401);
  assert.deepEqual(console.warn.mock.calls.map(call => call.arguments), [['portal_login_failure', 'verification']]);
  for (const value of [credential, account, nonce, process.env.SESSION_SECRET]) {
    assert.equal(JSON.stringify(result).includes(value), false);
  }
});

test('legacy redirect handles a streamed form body and rejects duplicate credentials', async t => {
  const verifier = mockGoogle(t);
  const data = new URLSearchParams(post.body).toString();
  const result = await request({
    ...post, body: undefined,
    async *[Symbol.asyncIterator]() { yield Buffer.from(data.slice(0, 7)); yield data.slice(7); }
  });
  assert.equal(result.status, 303);
  assert.equal(result.headers.location, '/');
  for (const raw of [data + '&credential=second', data + '&g_csrf_token=example']) {
    const malformed = await request({ ...post, body: Buffer.from(raw) });
    assert.equal(malformed.headers.location, '/?auth=format');
    assert.equal(malformed.headers['set-cookie'], undefined);
  }
  assert.equal(verifier.mock.callCount(), 1);
});

test('production requires the intended address set and only exposes a configuration flag', async t => {
  process.env.VERCEL_ENV='production';
  assert.equal((await request()).body.configured,false);
  const digest = createHash('sha256').update([account,email2].sort().join(',')).digest('hex');
  process.env.ALLOWED_EMAILS_SHA256 = digest;
  process.env.ALLOWED_EMAILS = email2 + '; ' + account.toUpperCase();
  const result = await request();
  assert.deepEqual(result.body,{configured:true, authenticated:false, clientId});
  for (const email of [account,email2]) {
    const {nonce,submit}=await beginPopup();
    const verifier=mockGoogle(t,{...claims,nonce,email});
    assert.equal((await submit()).status,200);
    verifier.mock.restore();
  }
  for(const emails of [account,account+','+account,account+','+email2+',other@gmail.com']) {
    process.env.ALLOWED_EMAILS=emails;
    assert.equal((await request()).body.configured,false);
  }
  assert.equal(JSON.stringify(result).includes(digest),false);
});

test('only the browser that supplied a verified identity may see its selected account', async t => {
  const {nonce,submit}=await beginPopup();
  const selected='person@example.test';
  const verifier=mockGoogle(t,{...claims,nonce,email:selected});
  const result=await submit();
  checkFailure(result,'account',403,selected);
  assert.match(result.headers['cache-control'],/no-store/);
  assert.equal(JSON.stringify(result).includes(email2),false);
  assert.equal(JSON.stringify(console.warn.mock.calls.map(c=>c.arguments)).includes(selected),false);
  const legacy=await request(post);
  assert.equal(legacy.headers.location,'/?auth=account');
  assert.equal(JSON.stringify(legacy).includes(selected),false);
  verifier.mock.restore();
  mockGoogle(t,{...claims,nonce,email:selected,email_verified:false});
  checkFailure(await submit(),'verification',401);
});
