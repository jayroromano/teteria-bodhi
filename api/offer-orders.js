const {
  verifyToken, extractSessionToken, isTokenRevoked, validateCsrfProtection,
  checkRateLimit, getClientIp, hashRateLimitKey
} = require('../lib/auth');
const { supabaseRequest } = require('../lib/db');
const { setCors } = require('../lib/cors');
const { hasOfferStagingAccess } = require('../lib/offer-environment');
const redeem = require('../lib/offer-redeem');

const orders = '/rest/v1/online_offer_orders';
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const testEmail = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.invalid$/i;
const errors = {
  missing: [404, 'Pedido no encontrado.'],
  expired: [409, 'El pedido ha caducado. Crea uno nuevo desde la oferta.'],
  unavailable: [409, 'La oferta ya no está disponible o se ha agotado.'],
  conflict: [409, 'La referencia ya se utilizó con otros datos.']
};

async function rpc(name, input, res) {
  const result = await supabaseRequest(`/rest/v1/rpc/${name}`, 'POST', input);
  if (result.status !== 200 || !result.data) throw new Error('Orders unavailable');
  if (Object.hasOwn(errors, result.data.error)) {
    const [code, error] = errors[result.data.error];
    return res.status(code).json({ error });
  }
  return res.json(result.data);
}

module.exports = async function handler(req, res) {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/api/offer-redeem' || url.searchParams.get('redeem') === '1' || req.query?.redeem === '1') {
    return redeem(req, res);
  }
  setCors(req, res, 'GET, POST, OPTIONS');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(204).end();

  const params = url.searchParams;
  const read = req.method === 'GET';
  const admin = params.get('admin') === '1';
  if (!hasOfferStagingAccess()) {
    return read && !admin ? res.json({ available: false })
      : res.status(503).json({ error: 'Los pedidos de prueba requieren el entorno de pruebas.' });
  }

  try {
    if (admin) {
      const { token } = extractSessionToken(req);
      if (!token || !verifyToken(token) || !validateCsrfProtection(req) || await isTokenRevoked(token)) {
        return res.status(401).json({ error: 'Acceso de administrador requerido.' });
      }
    }
    if (read && !admin) {
      const result = await supabaseRequest(`${orders}?select=id&limit=0`);
      return res.json({ available: result.status === 200 });
    }
    if (read) {
      const result = await supabaseRequest(`${orders}?select=id,offer_name,email,amount_cents,created_at,expires_at,paid_at&order=created_at.desc,id.desc&limit=50`);
      if (result.status !== 200) throw new Error('Orders unavailable');
      const items = result.data;
      const paidIds = items.filter(item => item.paid_at).map(item => item.id);
      if (paidIds.length) {
        const redemptions = await supabaseRequest(`/rest/v1/online_offer_redemptions?order_id=in.(${paidIds.join(',')})&select=order_id,redeemed_at`);
        if (redemptions.status === 200) {
          const byOrder = new Map(redemptions.data.map(row => [row.order_id, row.redeemed_at]));
          for (const item of items) item.redeemed_at = byOrder.get(item.id) ?? null;
        }
      }
      return res.json({ items });
    }
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'GET, POST, OPTIONS');
      return res.status(405).json({ error: 'Método no permitido.' });
    }
    const body = req.body;
    if (admin) {
      if (typeof body?.id !== 'string' || !uuid.test(body.id)) {
        return res.status(400).json({ error: 'Pedido no válido.' });
      }
      return await rpc('pay_online_offer_test_order', { p_id: body.id }, res);
    }
    if (!validateCsrfProtection(req)) {
      return res.status(403).json({ error: 'Esta solicitud debe salir de la vista previa.' });
    }
    const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
    if (!testEmail.test(email) || email.length > 254 || typeof body?.offer_id !== 'string' ||
      !uuid.test(body.offer_id) || typeof body?.request_id !== 'string' || !uuid.test(body.request_id)) {
      return res.status(400).json({ error: 'Usa una oferta válida y un correo ficticio que termine en .invalid.' });
    }
    const rate = await checkRateLimit(hashRateLimitKey('offer-order-test', getClientIp(req)), 15, 300000);
    if (!rate.allowed) {
      return rate.unavailable || rate.status === 503
        ? res.status(503).json({ error: 'El servicio de pedidos de prueba no está disponible.' })
        : res.status(429).json({ error: 'Demasiados pedidos de prueba. Espera unos minutos.' });
    }
    return await rpc('create_online_offer_test_order',
      { p_offer_id: body.offer_id, p_request_id: body.request_id, p_email: email }, res);
  } catch {
    return read && !admin ? res.json({ available: false })
      : res.status(503).json({ error: 'No se pudo acceder a los pedidos de prueba en Supabase.' });
  }
};
