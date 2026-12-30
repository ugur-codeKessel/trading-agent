import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { OAuth2Client } from 'google-auth-library';
import { signIn } from '../lib/auth.mjs';
import { createReportHandler } from '../api/report.mjs';

const day = '2026-12-30';
const now = Date.parse(day + 'T13:00:00Z');
const stamp = offset => new Date(now + offset).toISOString();
const snapshot = () => ({
  schema_version: 1, mode: 'paper_trading', captured_at: stamp(0), trading_day: day,
  currency: 'EUR', market_data_live: false, daily_pnl: -1.5, realized_pnl: 0, unrealized_pnl: null,
  positions: [{ symbol: 'XYZ', quantity: 3, currency: null, security_type: 'STK', local_symbol: 'XYZ' }],
  decisions: [{
    timestamp: day + 'T07:40:00.123456-05:00', symbol: 'XYZ', kind: 'news', action: 'passed',
    title: 'Test news', reason: 'Too early', source: null, agent: null, direction: 'down',
    chance: 0.56, horizon_days: 5
  }]
});

async function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now });
  const secret = randomBytes(32).toString('hex');
  const storageKey = randomBytes(32).toString('hex');
  const env = {
    GOOGLE_CLIENT_ID: 'test-client.apps.googleusercontent.com', ALLOWED_EMAILS: 'report.test+fake@gmail.com',
    SESSION_SECRET: randomBytes(32).toString('hex'), PAPER_UPLOAD_TOKEN: secret, BLOB_READ_WRITE_TOKEN: storageKey
  };
  const old = Object.keys(env).map(key => [key, process.env[key]]);
  t.after(() => {
    for (const [k, v] of old) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  Object.assign(process.env, env);
  t.mock.method(OAuth2Client.prototype, 'verifyIdToken', async () => ({ getPayload: () => ({
    sub: 'synthetic', aud: env.GOOGLE_CLIENT_ID, email: env.ALLOWED_EMAILS, email_verified: true
  }) }));
  const cookie = (await signIn({ headers: { cookie: 'g_csrf_token=example' } },
    { credential: 'example', g_csrf_token: 'example' })).split(';')[0];
  const headers = { 'content-type': 'application/json; charset=utf-8', authorization: 'Bearer ' + secret };
  const files = new Map();
  const calls = [];
  const storage = {
    async list({ prefix, cursor, token }) {
      calls.push('list');
      assert.equal(token, storageKey);
      assert.equal(prefix, 'paper/');
      const start = Number(cursor || 0);
      const blobs = [...files.keys()].slice(start, start + 10).map(pathname => ({ pathname }));
      return { blobs, hasMore: files.size > start + 10, cursor: String(start + 10) };
    },
    async get(key, options) {
      calls.push('get');
      assert.deepEqual(options, { token: storageKey, access: 'private', useCache: false });
      if (!files.has(key)) return null;
      const body = files.get(key);
      return { statusCode: 200, stream: new Response(body).body, blob: { size: body.length, etag: 'etag' } };
    },
    async put(key, body, options) {
      calls.push('put');
      assert.equal(options.token, storageKey);
      assert.equal(options.access, 'private');
      assert.equal(options.addRandomSuffix, false);
      assert.equal(options.allowOverwrite, files.has(key));
      assert.equal(options.ifMatch, files.has(key) ? 'etag' : undefined);
      files.set(key, body);
      return { url: 'https://storage.example.test/private' };
    }
  };
  const handle = createReportHandler(storage);
  async function send(req) {
    const output = {};
    const res = {
      setHeader(k, v) { output[k] = v; },
      end(value) {
        for (const s of [secret, storageKey, env.SESSION_SECRET, 'storage.example.test']) {
          assert.equal(value.includes(s), false);
        }
        output.body = JSON.parse(value);
      }
    };
    await handle(req, res);
    assert.match(output['Cache-Control'], /no-store/);
    return { status: res.statusCode, ...output };
  }
  const get = (query = '') => send({ method: 'GET', url: '/api/report' + query, headers: { cookie } });
  const post = (body = snapshot(), extra = {}) => send({ method: 'POST', url: '/api/report', headers, body, ...extra });
  return { send, get, post, headers, files, storage, calls, cookie };
}

test('GET needs a signed session, POST needs a separate Bearer token and JSON', async t => {
  const { send, post, headers, calls, cookie } = await fixture(t);
  assert.equal((await send({ method: 'GET', headers })).status, 401);
  assert.equal((await send({ method: 'DELETE', headers })).status, 405);
  for (const authorization of [undefined, 'Bearer bad', headers.authorization + '1']) {
    assert.equal((await post(snapshot(), { headers: { ...headers, authorization, cookie } })).status, 401);
  }
  assert.equal((await post(snapshot(), { headers: { ...headers, 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await post(snapshot(), { headers: { ...headers, 'content-length': '5000000' } })).status, 413);
  assert.equal((await post('{')).status, 400);
  assert.deepEqual(calls, []);
});

test('replacing a Gmail entry with its Workspace namesake immediately revokes the old report session', async t => {
  const { get, calls } = await fixture(t);
  assert.equal((await get()).status, 200);
  calls.length = 0;
  process.env.ALLOWED_EMAILS = 'report.test+fake@company.example,other.person@gmail.com';
  assert.equal((await get()).status, 401);
  assert.deepEqual(calls, []);
});

test('missing configuration cannot allow a write or an unauthenticated read', async t => {
  const { post, get, calls, send } = await fixture(t);
  delete process.env.PAPER_UPLOAD_TOKEN;
  assert.equal((await post()).status, 503);
  delete process.env.BLOB_READ_WRITE_TOKEN;
  assert.equal((await post()).status, 503);
  assert.equal((await send({ method: 'GET', headers: {} })).status, 401);
  assert.deepEqual((await get()).body, { days: [], report: null, configured: false });
  assert.deepEqual(calls, []);
});

test('valid private snapshots persist one file per day and reject out-of-order uploads', async t => {
  const { post, get, files } = await fixture(t);
  assert.deepEqual((await get()).body, { days: [], report: null, configured: true });
  assert.equal((await post(JSON.stringify(snapshot()))).status, 201);
  const updated = { ...snapshot(), captured_at: stamp(5000), daily_pnl: 2 };
  assert.equal((await post(updated)).status, 201);
  assert.equal((await post()).status, 409);
  assert.deepEqual([...files.keys()], ['paper/' + day + '.json']);
  assert.deepEqual((await get()).body, { days: [day], report: updated, configured: true });
  assert.deepEqual((await get('?day=' + day)).body.report, updated);
  assert.equal((await get('?day=2026-12-29')).body.report, null);
  delete process.env.PAPER_UPLOAD_TOKEN;
  assert.deepEqual((await get()).body, { days: [day], report: updated, configured: false });
});

test('rejects live, stale, future, malformed, credential or account-bearing reports', async t => {
  const { post, calls } = await fixture(t);
  const base = snapshot();
  for (const change of [
    { mode: 'live_trading' }, { schema_version: '1' }, { trading_day: '2026-12-29' },
    { captured_at: stamp(-900001) }, { captured_at: stamp(120001) }, { captured_at: 'invalid' },
    { account: 'DU123456' }, { currency: 'eur' }, { market_data_live: 'false' }, { daily_pnl: Infinity },
    { decisions: null }, { positions: [{ ...base.positions[0], account: 'U123456' }] },
    ...[{ reason: 'DU123456' }, { reason: 'password=xyz' }, { title: 'x'.repeat(501) }, { action: null },
        { reason: 'a\nb' }, { timestamp: '2026-12-29T22:00:00Z' }].map(x => ({
      decisions: [{ ...base.decisions[0], ...x }]
    }))
  ]) assert.equal((await post({ ...base, ...change })).status, 400);
  assert.deepEqual(calls, []);
  assert.equal((await post({ ...base, captured_at: stamp(-900000) })).status, 201);
  assert.equal((await post({ ...base, captured_at: stamp(120000) })).status, 201);
});

test('calendar selection validates dates, follows pagination and returns newest 31 only', async t => {
  const { files, get, calls } = await fixture(t);
  for (const query of ['?day=', '?day=2026-02-30', '?day=../secret', '?day=' + day + '&day=' + day]) {
    assert.equal((await get(query)).status, 400);
  }
  assert.deepEqual(calls, []);
  for (let i = 34; i >= 0; i--) {
    const time = stamp(-i * 86400000);
    const date = time.slice(0, 10);
    files.set('paper/' + date + '.json', JSON.stringify({
      ...snapshot(), captured_at: time, trading_day: date, decisions: []
    }));
  }
  files.set('paper/2099-02-31.json', '{}');
  files.set('paper/unrelated.json', '{}');
  const result = await get();
  assert.equal(result.body.days.length, 31);
  assert.equal(result.body.days[0], day);
  assert.equal(result.body.days.at(-1), '2026-11-30');
  assert.equal(result.body.report.trading_day, day);
  assert.equal((await get('?day=2026-11-26')).body.report.trading_day, '2026-11-26');
});

test('invalid stored data and service errors never expose raw bodies or secrets', async t => {
  const { get, storage, files } = await fixture(t);
  files.set('paper/' + day + '.json', JSON.stringify({ ...snapshot(), account: 'DU123456' }));
  assert.equal((await get()).status, 503);
  storage.list = async () => { throw new Error(process.env.BLOB_READ_WRITE_TOKEN); };
  assert.deepEqual((await get()).body, { error: 'report_unavailable' });
});
