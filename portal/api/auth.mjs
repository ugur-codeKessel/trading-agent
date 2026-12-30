import { clearCookie, publicClientId, sessionEmail, signIn } from '../lib/auth.mjs';

function json(res, status, data) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(data));
}

function loginBody(req) {
  const type = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/x-www-form-urlencoded' && type !== 'application/json') return null;
  // Vercel parses these request bodies. Also accept the raw encoded body.
  const body = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : req.body;
  if (typeof body !== 'string') return body;
  if (body.length > 32768) return null;
  if (type === 'application/json') return JSON.parse(body);
  const params = new URLSearchParams(body);
  if (params.getAll('credential').length !== 1 || params.getAll('g_csrf_token').length !== 1) return null;
  return Object.fromEntries(params);
}

export default async function auth(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const clientId = publicClientId();
  if (req.method === 'GET') {
    const email = await sessionEmail(req);
    return json(res, 200, {
      configured: Boolean(clientId),
      authenticated: Boolean(email),
      ...(email ? { email } : clientId ? { clientId } : {})
    });
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return json(res, 405, { error: 'method_not_allowed' });
  }

  if (new URL(req.url, 'https://localhost').searchParams.get('logout') === '1') {
    const { origin, host } = req.headers;
    if (!host || origin !== 'https://' + host) return json(res, 403, { error: 'invalid_origin' });
    res.setHeader('Set-Cookie', clearCookie());
    return json(res, 200, { authenticated: false });
  }

  // Google Identity Services redirect mode submits a form POST, not an XHR.
  let session;
  try {
    session = await signIn(req, loginBody(req));
  } catch {
    // Invalid tokens and malformed requests are denied without exposing credentials.
  }
  if (session) res.setHeader('Set-Cookie', session);
  res.statusCode = 303;
  res.setHeader('Location', session ? '/' : '/?auth=denied');
  res.end();
}
