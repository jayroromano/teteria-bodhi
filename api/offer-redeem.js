const { readFileSync } = require('node:fs');
const QRCode = require('qrcode');
const { setCors } = require('../lib/cors');
const { supabaseRequest } = require('../lib/db');
const { hasOfferStagingAccess } = require('../lib/offer-environment');
const staff = require('../lib/offer-staff');
const {
  verifyToken, extractSessionToken, isTokenRevoked, validateCsrfProtection,
  checkRateLimit, getClientIp, hashRateLimitKey
} = require('../lib/auth');

const uuid = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const idPattern = new RegExp(`^${uuid}$`, 'i');
const qrPattern = new RegExp(`^BODHI-TEST:(${uuid})$`, 'i');

async function limited(req, res, key, limit) {
  const result = await checkRateLimit(hashRateLimitKey(key, getClientIp(req)), limit, 300000);
  if (result.allowed) return false;
  res.status(result.unavailable || result.status === 503 ? 503 : 429)
    .json({ error: 'Espera unos minutos antes de volver a intentarlo.' });
  return true;
}

async function ticket(req, res) {
  const id = req.body?.id;
  if (typeof id !== 'string' || !idPattern.test(id)) return res.status(400).json({ error: 'Pedido no válido.' });
  if (await limited(req, res, 'offer-ticket', 30)) return;
  const order = await supabaseRequest(`/rest/v1/online_offer_orders?id=eq.${id}&select=offer_name,paid_at,expires_at`);
  if (order.status !== 200) throw new Error('Order unavailable');
  const [purchase] = order.data;
  if (!purchase) return res.status(404).json({ error: 'Pedido no encontrado.' });
  if (!purchase.paid_at) {
    return res.json({ state: Date.parse(purchase.expires_at) <= Date.now() ? 'expired' : 'pending' });
  }

  const result = await supabaseRequest(`/rest/v1/online_offer_redemptions?order_id=eq.${id}&select=code,qr_token,expires_at,redeemed_at`);
  if (result.status !== 200 || !result.data?.length) throw new Error('Ticket unavailable');
  const [record] = result.data;
  if (record.redeemed_at) return res.json({ state: 'used' });
  if (Date.parse(record.expires_at) <= Date.now()) return res.json({ state: 'expired' });

  const image = await QRCode.toDataURL(`BODHI-TEST:${record.qr_token}`, { width: 240, margin: 3 });
  return res.json({ state: 'ready', code: record.code, image, expires_at: record.expires_at, name: purchase.offer_name });
}

module.exports = async function handler(req, res) {
  setCors(req, res, 'GET, POST, OPTIONS');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (!hasOfferStagingAccess()) return res.status(404).json({ error: 'Canje de pruebas no disponible.' });
  const action = req.body?.action;

  try {
    if (req.method === 'GET') {
      if (new URL(req.url, 'http://localhost').searchParams.get('scanner') === '1') {
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        return res.send(readFileSync(require.resolve('jsqr')));
      }
      return res.json({ authenticated: staff.hasStaffSession(req), configured: staff.staffEnabled() });
    }

    if (req.method !== 'POST') {
      res.setHeader('Allow', 'GET, POST, OPTIONS');
      return res.status(405).json({ error: 'Método no permitido.' });
    }
    if (!validateCsrfProtection(req)) return res.status(403).json({ error: 'Solicitud de origen no autorizado.' });

    if (action === 'ticket') return await ticket(req, res);

    if (action === 'login') {
      if (!staff.staffEnabled()) return res.status(503).json({ error: 'Falta configurar la contraseña de canje para Preview.' });
      if (await limited(req, res, 'offer-staff-login', 5)) return;
      if (!staff.canSignIn(req.body.password)) return res.status(401).json({ error: 'Contraseña de canje incorrecta.' });
      res.setHeader('Set-Cookie', staff.sessionCookie(req));
      return res.json({ authenticated: true });
    }
    if (action === 'logout') {
      res.setHeader('Set-Cookie', staff.sessionCookie(req, true));
      return res.json({ authenticated: false });
    }

    if (action !== 'redeem') return res.status(400).json({ error: 'Acción no válida.' });
    const admin = req.body.admin === true;
    if (admin) {
      const { token } = extractSessionToken(req);
      if (!token || !verifyToken(token) || await isTokenRevoked(token)) {
        return res.status(401).json({ error: 'Inicia sesión en el panel para canjear.' });
      }
    } else if (!staff.hasStaffSession(req)) {
      return res.status(401).json({ error: 'Inicia sesión como personal para canjear.' });
    }
    const value = typeof req.body.value === 'string' ? req.body.value.trim() : '';
    const code = /^\d{6}$/.test(value) ? value : null;
    const token = admin ? null : value.match(qrPattern)?.[1] ?? null;
    if (!code && !token) return res.status(400).json({ error: 'Introduce un código de seis dígitos o escanea un QR válido.' });
    if (await limited(req, res, 'offer-redeem', 20)) return;
    const result = await supabaseRequest('/rest/v1/rpc/redeem_online_offer_test_ticket', 'POST',
      { p_code: code, p_token: token, p_actor: admin ? 'admin' : 'staff' });
    if (result.status !== 200 || !result.data) throw new Error('Redemption unavailable');
    if (result.data.error === 'invalid') return res.status(404).json({ error: 'Código no válido o pedido sin pagar.' });
    if (result.data.error === 'expired') return res.status(409).json({ error: 'El código ha caducado.' });
    if (result.data.error === 'used') return res.status(409).json({ error: 'Este pedido ya se canjeó.' });
    return res.json(result.data);
  } catch {
    return res.status(503).json({ error: 'No se pudo completar la operación de canje de prueba.' });
  }
};
