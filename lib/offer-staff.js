const { createHash, createHmac, randomBytes, timingSafeEqual } = require('node:crypto');
const { parseCookies } = require('./auth');

const duration = 8 * 60 * 60;
const cookieName = 'bodhi_offer_staff';

function password() {
  const value = process.env.OFFER_STAFF_PASSWORD;
  return typeof value === 'string' && value.length >= 16 && value.length <= 256 ? value : '';
}

function equal(a, b) {
  const hash = value => createHash('sha256').update(value).digest();
  return timingSafeEqual(hash(a), hash(b));
}

function canSignIn(value) {
  const key = password();
  return Boolean(key && typeof value === 'string' && value.length <= 256 && equal(value, key));
}

function signature(data, key) {
  return createHmac('sha256', key).update(`bodhi-offer-staff:${data}`).digest('hex');
}

function sessionCookie(req, clear = false) {
  const data = `${Math.floor(Date.now() / 1000) + duration}.${randomBytes(16).toString('hex')}`;
  const value = clear ? '' : `${data}.${signature(data, password())}`;
  const secure = process.env.VERCEL || req.secure ? '; Secure' : '';
  return `${cookieName}=${value}; Path=/api/offer-redeem; Max-Age=${clear ? 0 : duration}; HttpOnly; SameSite=Strict${secure}`;
}

function hasStaffSession(req) {
  const key = password();
  const token = parseCookies(req.headers.cookie)[cookieName];
  if (!key || typeof token !== 'string' || !/^\d{10}\.[a-f0-9]{32}\.[a-f0-9]{64}$/.test(token)) return false;
  const [expiry, nonce, mac] = token.split('.');
  const seconds = Number(expiry) - Math.floor(Date.now() / 1000);
  return seconds > 0 && seconds <= duration && equal(mac, signature(`${expiry}.${nonce}`, key));
}

module.exports = { hasStaffSession, canSignIn, sessionCookie, staffEnabled: () => Boolean(password()) };
