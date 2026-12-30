import { clearCookie, clearChallenge, createChallenge, LoginError, publicClientId, sessionEmail, signIn } from '../lib/auth.mjs';

function json(res, status, data) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(data));
}

async function parseBody(req, popup) {
  const type = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (type !== (popup ? 'application/json' : 'application/x-www-form-urlencoded')) return null;
  let body = req.body;
  if (body === undefined && req[Symbol.asyncIterator]) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += Buffer.byteLength(chunk);
      if (size > 32768) return null;
      chunks.push(Buffer.from(chunk));
    }
    body = Buffer.concat(chunks);
  }
  if (Buffer.isBuffer(body)) body = body.toString('utf8');
  if (typeof body !== 'string') return body;
  if (body.length > 32768) return null;
  if (popup) return JSON.parse(body);
  const params = new URLSearchParams(body);
  if (params.getAll('credential').length !== 1 || params.getAll('g_csrf_token').length !== 1) return null;
  return Object.fromEntries(params);
}

function sameOrigin(req) {
  const { host, origin } = req.headers;
  return Boolean(host && origin === 'https://' + host);
}

function reject(res, popup, code, selectedEmail) {
  // Fixed codes only. Verification libraries may include raw tokens in errors.
  console.warn('portal_login_failure', code);
  if (popup) {
    const status = {account:403, challenge:403, origin:403, format:400, verification:401}[code] || 503;
    if (code === 'account' && selectedEmail) return json(res, status, {error:code, selectedEmail});
    return json(res, status, {error:code});
  }
  res.statusCode = 303;
  res.setHeader('Location', '/?auth=' + code);
  res.end();
}

export default async function auth(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const params = new URL(req.url, 'https://localhost').searchParams;
  const clientId = publicClientId();
  if (req.method === 'GET') {
    const email = await sessionEmail(req);
    const start = params.get('start') === '1' && clientId && !email;
    return json(res, 200, {
      configured: Boolean(clientId),
      authenticated: Boolean(email),
      ...(email ? { email } : clientId ? { clientId } : {}),
      ...(start ? { nonce:createChallenge(req, res) } : {})
    });
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return json(res, 405, { error: 'method_not_allowed' });
  }
  if (params.get('logout') === '1') {
    if (!sameOrigin(req)) return json(res, 403, { error: 'invalid_origin' });
    res.setHeader('Set-Cookie', clearCookie());
    return json(res, 200, { authenticated: false });
  }
  const popup = params.get('popup') === '1';
  if (popup && !sameOrigin(req)) return reject(res, true, 'origin');
  let body;
  try { body = await parseBody(req, popup); } catch { /* Invalid input */ }
  if (!body) return reject(res, popup, 'format');
  let session;
  try {
    session = await signIn(req, body, {popup});
  } catch (error) {
    if (error instanceof LoginError) return reject(res, popup, error.code, error.selectedEmail);
    return reject(res, popup, 'session');
  }
  res.setHeader('Set-Cookie', popup ? [session, clearChallenge()] : session);
  if (popup) return json(res, 200, {authenticated:true});
  res.statusCode = 303;
  res.setHeader('Location', '/');
  res.end();
}
