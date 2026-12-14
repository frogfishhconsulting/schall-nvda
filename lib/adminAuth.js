// Admin login: username + password from env, signed session cookie, Redis rate limit.
// Env (Vercel > Settings > Environment Variables): ADMIN_USER, ADMIN_PASSWORD, ADMIN_SESSION_SECRET.
// If any is missing, login is refused ("not configured"). Nothing here ever lets a request through by default.

const crypto = require('crypto');
const pd = require('./pipedrive');

const COOKIE = 'sbs_session';
const TTL_S = 7 * 24 * 3600;
const MAX_FAILS = 10;
const WINDOW_S = 15 * 60;

function config() {
  const user = process.env.ADMIN_USER, pass = process.env.ADMIN_PASSWORD, secret = process.env.ADMIN_SESSION_SECRET;
  if (!user || !pass || !secret) return null;
  return { user, pass, secret };
}

// Signing key is bound to the credentials, so changing the password signs everyone out.
function signingKey(c) {
  return crypto.createHash('sha256').update(`${c.secret}|${c.user}|${c.pass}`).digest();
}
const b64 = (s) => Buffer.from(s).toString('base64url');
const hmac = (key, s) => crypto.createHmac('sha256', key).update(s).digest('base64url');

// Constant-time string compare (HMAC both sides to equal length first).
function safeEqual(a, b) {
  const k = crypto.randomBytes(32);
  return crypto.timingSafeEqual(crypto.createHmac('sha256', k).update(String(a)).digest(), crypto.createHmac('sha256', k).update(String(b)).digest());
}

function checkCredentials(c, user, pass) {
  const u = safeEqual(user || '', c.user);
  const p = safeEqual(pass || '', c.pass);
  return u & p ? true : false; // both always evaluated
}

function makeSession(c) {
  const payload = b64(JSON.stringify({ u: c.user, exp: Math.floor(Date.now() / 1000) + TTL_S }));
  return `${payload}.${hmac(signingKey(c), payload)}`;
}

function readCookie(req, name) {
  const m = (req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return m ? decodeURIComponent(m[1]) : null;
}

function sessionValid(req) {
  const c = config();
  if (!c) return false;
  const raw = readCookie(req, COOKIE);
  if (!raw || raw.indexOf('.') < 1) return false;
  const [payload, sig] = raw.split('.');
  if (!sig || !safeEqual(sig, hmac(signingKey(c), payload))) return false;
  try {
    const d = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return d.exp > Date.now() / 1000;
  } catch (e) { return false; }
}

const sessionCookie = (value) => `${COOKIE}=${encodeURIComponent(value)}; Path=/; Max-Age=${TTL_S}; HttpOnly; Secure; SameSite=Lax`;
// Also clears the retired ?k= link cookie (sbs_admin) left in older browsers.
const clearCookies = () => [`${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`, `sbs_admin=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`];

function clientIp(req) {
  const xf = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xf || String(req.headers['x-real-ip'] || '') || 'unknown';
}

// Returns { blocked, error }. If Redis is unreachable we refuse the login (fail closed).
async function rateLimited(req) {
  try {
    const n = Number(await pd.redis(['GET', 'admin:loginfail:' + clientIp(req)])) || 0;
    return { blocked: n >= MAX_FAILS };
  } catch (e) { return { blocked: true, error: true }; }
}
async function recordFail(req) {
  const k = 'admin:loginfail:' + clientIp(req);
  try { const n = await pd.redis(['INCR', k]); if (Number(n) === 1) await pd.redis(['EXPIRE', k, String(WINDOW_S)]); } catch (e) {}
}
async function clearFails(req) {
  try { await pd.redis(['DEL', 'admin:loginfail:' + clientIp(req)]); } catch (e) {}
}

// Only allow redirects back into the admin.
function safeNext(v) {
  const s = String(v || '');
  return /^\/admin(\/[a-z]*)?(\?[^\s]*)?$/.test(s) && !s.startsWith('/admin/login') && !s.startsWith('/admin/logout') ? s : '/admin';
}

module.exports = { config, checkCredentials, makeSession, sessionValid, sessionCookie, clearCookies, rateLimited, recordFail, clearFails, safeNext, readCookie, MAX_FAILS };
