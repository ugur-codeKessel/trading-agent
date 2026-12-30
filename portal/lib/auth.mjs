import { timingSafeEqual } from 'node:crypto';
import { OAuth2Client } from 'google-auth-library';
import { SignJWT, jwtVerify } from 'jose';

const google = new OAuth2Client();
const ISSUER = 'trading-portal';
const COOKIE = '__Host-portal';
const MAX_AGE = 8 * 60 * 60;

function gmail(value) {
  if (typeof value !== 'string' || value.length > 254) return null;
  const email = value.toLowerCase();
  // Do not collapse dots or remove +suffixes. Access requires an exact match.
  return /^[a-z0-9][a-z0-9.+_-]*@gmail\.com$/.test(email) ? email : null;
}

function config() {
  const clientId = process.env.GOOGLE_CLIENT_ID?.trim();
  const key = Buffer.from(process.env.SESSION_SECRET?.trim() || '', 'utf8');
  const emails = (process.env.ALLOWED_EMAILS || '').split(/[,;\s]+/).filter(Boolean).map(gmail);
  if (!clientId || key.length < 32 || !emails.length || emails.includes(null)) return null;
  return { clientId, key, allowed: new Set(emails) };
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

function validCsrf(req, value) {
  const expected = cookie(req, 'g_csrf_token');
  if (!expected || typeof value !== 'string' || !value || value.length > 1024) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(value);
  return a.length === b.length && timingSafeEqual(a, b);
}

function sessionCookie(token, lifetime) {
  return COOKIE + '=' + token + '; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=' + lifetime;
}

export function clearCookie() {
  return sessionCookie('', 0);
}

export async function signIn(req, body) {
  const settings = config();
  const credential = body?.credential;
  if (!settings || !validCsrf(req, body?.g_csrf_token) ||
      typeof credential !== 'string' || !credential || credential.length > 16384) return null;

  // Google's verifier checks the signature, time window, issuer and audience.
  const ticket = await google.verifyIdToken({ idToken: credential, audience: settings.clientId });
  const user = ticket.getPayload();
  const email = gmail(user?.email);
  if (!email || !settings.allowed.has(email) || user.email_verified !== true ||
      !user.sub || user.aud !== settings.clientId) return null;

  // Never store the Google credential in the browser or session.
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
    const email = gmail(payload.email);
    // Re-check permissions even for sessions created before a config change.
    return settings.allowed.has(email) ? email : null;
  } catch {
    return null;
  }
}
