const { verifyToken, extractSessionToken, isTokenRevoked, validateCsrfProtection } = require('../lib/auth');
const { supabaseRequest } = require('../lib/db');
const { setCors } = require('../lib/cors');
const { isOfferPreview, hasOfferStagingAccess } = require('../lib/offer-environment');

const offers = '/rest/v1/online_offers';
const settings = '/rest/v1/online_offer_settings?id=eq.true';
const fields = 'id,name,description,original_cents,promo_cents,stock,expires_at,position,active,has_image';
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const demo = [
  { name: 'Chai y merienda', description: 'Té chai especiado y un gofre para acompañarlo.', original_cents: 950, promo_cents: 750, stock: 8, image: 'https://images.unsplash.com/photo-1541167760496-1628856ab772?auto=format&fit=crop&w=800&q=80' },
  { name: 'Dúo de batidos', description: 'Dos batidos para compartir en el local.', original_cents: 1100, promo_cents: 850, stock: null, image: 'https://images.unsplash.com/photo-1572490122747-3968b75cc699?auto=format&fit=crop&w=800&q=80' }
];

class InvalidOffer extends Error {}

function validate(item) {
  if (!item || typeof item !== 'object') throw new InvalidOffer('Faltan los datos de la oferta.');
  const name = typeof item.name === 'string' ? item.name.trim() : '';
  const description = typeof item.description === 'string' ? item.description.trim() : '';
  const { original_cents, promo_cents, stock, position, active, expires_at } = item;
  if (!name || name.length > 100 || !description || description.length > 500) {
    throw new InvalidOffer('Revisa el nombre y la descripción.');
  }
  const integer = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
  if (!integer(original_cents, 1, 1000000) || !integer(promo_cents, 1, original_cents - 1)) {
    throw new InvalidOffer('El precio promocional debe ser positivo e inferior al original.');
  }
  if ((stock !== null && !integer(stock, 0, 100000)) || !integer(position, 0, 100000) || typeof active !== 'boolean') {
    throw new InvalidOffer('Revisa las unidades, el orden y el estado.');
  }
  if (expires_at !== null && (typeof expires_at !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(expires_at) ||
    !Number.isFinite(Date.parse(expires_at)) || new Date(expires_at).toISOString() !== expires_at)) {
    throw new InvalidOffer('La fecha de caducidad no es válida.');
  }
  const record = { name, description, original_cents, promo_cents, stock, position, active, expires_at };
  if (item.image_jpeg !== undefined) {
    const encoded = item.image_jpeg;
    if (typeof encoded !== 'string' || encoded.length > 480000 || !/^[a-z0-9+/]+={0,2}$/i.test(encoded)) {
      throw new InvalidOffer('La fotografía debe ser JPEG y pesar menos de 360 KB.');
    }
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.length < 5 || bytes[0] !== 255 || bytes[1] !== 216 || bytes[2] !== 255 ||
      bytes[bytes.length - 2] !== 255 || bytes[bytes.length - 1] !== 217) {
      throw new InvalidOffer('La fotografía JPEG no es válida.');
    }
    record.image_jpeg = encoded;
  }
  return record;
}

async function query(path, method = 'GET', body) {
  const result = await supabaseRequest(path, method, body, { Prefer: 'return=representation' });
  if (result.status < 200 || result.status >= 300) throw new Error('Offers database unavailable');
  return result.data;
}

async function handler(req, res) {
  setCors(req, res, 'GET, POST, PATCH, DELETE, OPTIONS');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(204).end();

  const params = new URL(req.url, 'http://localhost').searchParams;
  const admin = params.get('admin') === '1';
  const id = params.get('id');
  const read = req.method === 'GET';

  if (read && !admin && params.get('available') === '1') {
    return res.json({ available: isOfferPreview() });
  }

  if (read && !admin && params.get('demo') === '1' && isOfferPreview()) {
    return res.json({ items: demo });
  }

  // Fail closed if a preview is ever configured with a different project.
  if (!hasOfferStagingAccess()) {
    return read && !admin && !id ? res.json({ items: [] }) : res.status(503).json({ error: 'El módulo requiere Supabase de pruebas.' });
  }

  try {
    if (admin || !read) {
      const { token } = extractSessionToken(req);
      if (!token || !verifyToken(token) || !validateCsrfProtection(req) || await isTokenRevoked(token)) {
        return res.status(401).json({ error: 'Acceso de administrador requerido.' });
      }
    }
    if (id !== null && !uuid.test(id)) throw new InvalidOffer('Oferta no válida.');
    const offerPath = `${offers}?id=eq.${id}`;
    const visibility = `active=eq.true&and=(or(expires_at.is.null,expires_at.gt.${encodeURIComponent(new Date().toISOString())}),or(stock.is.null,stock.gt.0))`;

    if (read) {
      const [section] = await query(`${settings}&select=enabled`);
      if (!admin && !section?.enabled) {
        return id ? res.status(404).end() : res.json({ items: [] });
      }
      if (id) {
        const [record] = await query(`${offerPath}&select=image_jpeg${admin ? '' : `&${visibility}`}`);
        if (!record?.image_jpeg) return res.status(404).end();
        res.setHeader('Content-Type', 'image/jpeg');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        return res.send(Buffer.from(record.image_jpeg, 'base64'));
      }
      const items = await query(`${offers}?select=${fields}&order=position.asc,id.asc${admin ? '' : `&${visibility}`}`);
      return res.json({ enabled: section?.enabled ?? false, items });
    }

    const body = req.body;
    if (req.method === 'PATCH' && params.get('section') === '1') {
      if (typeof body?.enabled !== 'boolean') throw new InvalidOffer('Estado de la sección no válido.');
      await query(settings, 'PATCH', { enabled: body.enabled });
      return res.json({ enabled: body.enabled });
    }
    if (req.method === 'POST' && id && params.get('duplicate') === '1') {
      const [record] = await query(`${offerPath}&select=name,description,original_cents,promo_cents,stock,position,image_jpeg`);
      if (!record) return res.status(404).json({ error: 'Oferta no encontrada.' });
      record.name = `${record.name.slice(0, 92)} (copia)`;
      await query(offers, 'POST', { ...record, active: false });
      return res.status(201).json({ success: true });
    }
    if (req.method === 'PATCH' && id && params.get('active') === '1') {
      if (typeof body?.active !== 'boolean') throw new InvalidOffer('Estado de la oferta no válido.');
      const updated = await query(`${offerPath}${body.active ? '&has_image=eq.true' : ''}`, 'PATCH', { active: body.active });
      if (!updated.length) throw new InvalidOffer('La oferta debe existir y tener fotografía para activarla.');
      return res.json({ success: true });
    }
    if ((req.method === 'POST' && !id) || (req.method === 'PATCH' && id)) {
      const record = validate(body);
      if (record.active && !record.image_jpeg) {
        const [previous] = id ? await query(`${offerPath}&select=has_image`) : [];
        if (!previous?.has_image) throw new InvalidOffer('Añade una fotografía antes de activar la oferta.');
      }
      const expectedStock = body.expected_stock;
      if (id && expectedStock !== null && (!Number.isInteger(expectedStock) || expectedStock < 0 || expectedStock > 100000)) {
        throw new InvalidOffer('Vuelve a abrir la oferta antes de guardarla.');
      }
      const stockFilter = expectedStock === null ? 'is.null' : `eq.${expectedStock}`;
      const saved = await query(id ? `${offerPath}&stock=${stockFilter}` : offers, id ? 'PATCH' : 'POST', record);
      if (!saved.length) return res.status(409).json({ error: 'La oferta o sus unidades han cambiado. Actualiza la lista y vuelve a editarla.' });
      return res.status(id ? 200 : 201).json({ success: true });
    }
    if (req.method === 'DELETE' && id) {
      const deleted = await query(offerPath, 'DELETE');
      if (!deleted.length) return res.status(404).json({ error: 'Oferta no encontrada.' });
      return res.json({ success: true });
    }
    res.setHeader('Allow', 'GET, POST, PATCH, DELETE, OPTIONS');
    return res.status(405).json({ error: 'Método no permitido.' });
  } catch (error) {
    if (error instanceof InvalidOffer) return res.status(400).json({ error: error.message });
    if (read && !admin && !id) return res.json({ items: [] });
    return res.status(503).json({ error: 'No se pudo acceder a las ofertas en Supabase de pruebas.' });
  }
}

module.exports = handler;
