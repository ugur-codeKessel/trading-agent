import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { OAuth2Client } from 'google-auth-library';
import { SignJWT, jwtVerify } from 'jose';

const google = new OAuth2Client();
const ISSUER = 'trading-portal';
const COOKIE = '__Host-portal';
const CHALLENGE = '__Host-portal-login';
const MAX_AGE = 8 * 60 * 60;

function address(value) {
  if (typeof value !== 'string' || value.length > 254) return null;
  const email = value.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9.+_-]{0,63}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(email) ? email : null;
}

function consumerGmail(email) {
  return /@(gmail|googlemail)\.com$/.test(email);
}

// Keep the full Workspace address, including its domain and all dots.
function identity(email) {
  if (!email || !consumerGmail(email)) return email;
  const local = email.split('@')[0];
  const username = /^[a-z0-9]+(?:\.[a-z0-9]+)*$/.test(local) ? local.replaceAll('.', '') : local;
  return username + '@gmail.com';
}

function config() {
  const clientId = process.env.GOOGLE_CLIENT_ID?.trim();
  const key = Buffer.from(process.env.SESSION_SECRET?.trim() || '', 'utf8');
  const emails = (process.env.ALLOWED_EMAILS || '').split(/[,;\s]+/).filter(Boolean).map(address);
  if (!clientId || key.length < 32 || !emails.length || emails.includes(null)) return null;
  // Check the actual server configuration against the separately provisioned
  // expected list. Neither addresses nor the reference digest leave the server.
  const expected = process.env.ALLOWED_EMAILS_SHA256?.trim();
  if (process.env.VERCEL_ENV === 'production' || expected) {
    const actual = createHash('sha256').update(emails.sort().join(',')).digest('hex');
    if (!expected || expected !== actual) return null;
  }
  return { clientId, key, allowed: new Set(emails.map(identity)) };
}

export function publicClientId() {
  return config()?.clientId || null;
}

function cookie(req, name) {
  const entries = (req.headers.cookie || '').split(';').map(value => value.trim())
    .filter(value => value.startsWith(name + '='));
  if (entries.length !== 1) return null;
  try {
    return decodeURIComponent(entries[0].slice(name.length + 1));
  } catch {
    return null;
  }
}

function same(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b || b.length > 1024) return false;
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function challengeCookie(value, lifetime) {
  return CHALLENGE + '=' + value + '; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=' + lifetime;
}

export function createChallenge(req, res) {
  const prior = cookie(req, CHALLENGE);
  const value = /^[A-Za-z0-9_-]{43}$/.test(prior || '') ? prior : randomBytes(32).toString('base64url');
  res.setHeader('Set-Cookie', challengeCookie(value, 600));
  return value;
}

export function clearChallenge() {
  return challengeCookie('', 0);
}

function sessionCookie(token, lifetime) {
  return COOKIE + '=' + token + '; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=' + lifetime;
}

export function clearCookie() {
  return sessionCookie('', 0);
}

export class LoginError extends Error {
  constructor(code) { super(code); this.code = code; }
}

export async function signIn(req, body, { popup = false } = {}) {
  const settings = config();
  const credential = body?.credential;
  if (!settings) throw new LoginError('configuration');
  const nonce = cookie(req, CHALLENGE);
  if (popup) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(nonce || '') || !same(nonce, req.headers['x-login-nonce'])) {
      throw new LoginError('challenge');
    }
  } else if (!same(cookie(req, 'g_csrf_token'), body?.g_csrf_token)) {
    // Older pages can still submit a GIS redirect form. Never skip either check.
    throw new LoginError('challenge');
  }
  if (typeof credential !== 'string' || !credential || credential.length > 16384) {
    throw new LoginError('format');
  }

  let user;
  try {
    const ticket = await google.verifyIdToken({ idToken: credential, audience: settings.clientId });
    user = ticket.getPayload();
  } catch {
    throw new LoginError('verification');
  }
  if (!user?.sub || user.aud !== settings.clientId || user.email_verified !== true) {
    throw new LoginError('verification');
  }
  if (popup && !same(nonce, user.nonce)) throw new LoginError('challenge');
  const email = address(user.email);
  if (!email || !settings.allowed.has(identity(email))) {
    const refusal = new LoginError('account');
    // Only the calling browser may see its own verified account after the nonce check.
    if (popup && typeof user.email === 'string' && user.email.length <= 254 &&
        /^[^@\s\p{C}]+@[^@\s\p{C}]+$/u.test(user.email)) {
      Object.defineProperty(refusal, 'selectedEmail', { value:user.email });
    }
    throw refusal;
  }
  // A verified third-party email alone does not establish Workspace ownership.
  // Require Google's signed hosted-domain claim as well as an exact list entry.
  if (!consumerGmail(email) &&
      (typeof user.hd !== 'string' || user.hd.toLowerCase() !== email.split('@')[1])) {
    throw new LoginError('verification');
  }

  const token = await new SignJWT({ email })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(user.sub)
    .setIssuer(ISSUER)
    .setAudience(settings.clientId)
    .setIssuedAt()
    .setExpirationTime(Math.floor(Date.now() / 1000) + MAX_AGE)
    .sign(settings.key);
  return sessionCookie(token, MAX_AGE);
}

export async function sessionEmail(req) {
  const settings = config();
  const token = cookie(req, COOKIE);
  if (!token || !settings || token.length > 4096) return null;
  try {
    const { payload } = await jwtVerify(token, settings.key, {
      issuer: ISSUER,
      audience: settings.clientId,
      algorithms: ['HS256'],
      typ: 'JWT',
      maxTokenAge: MAX_AGE,
      requiredClaims: ['sub', 'iat', 'exp', 'email']
    });
    const email = address(payload.email);
    return settings.allowed.has(identity(email)) ? email : null;
  } catch {
    return null;
  }
}
