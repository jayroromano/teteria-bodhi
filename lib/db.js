const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { Pool } = require('pg');
const parse = require('pg-connection-string').parse;

// Cargar variables de entorno si no estamos en entorno de pruebas
if (process.env.NODE_ENV !== 'test') {
  try {
    require('dotenv').config();
  } catch (e) {}
}

function isProduction() {
  return process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);
}

const isTest = process.env.NODE_ENV === 'test';

// ========================================================
// 1. CONFIGURACIÓN SUPABASE (REST API)
// ========================================================
// En modo test, las URLs y claves remotas quedan estrictamente deshabilitadas por defecto
const staticSupabaseUrl = isTest ? '' : (process.env.SUPABASE_URL || '').trim();
const staticSupabaseServiceKey = isTest ? '' : (process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_KEY || '').trim();
const staticSupabaseAnonKey = isTest ? '' : (process.env.SUPABASE_ANON_KEY || '').trim();

function getSupabaseConfig(privileged = true) {
  let url = (staticSupabaseUrl || process.env.SUPABASE_URL || '').trim();
  if (url === 'undefined' || url === 'null' || !url.startsWith('http')) url = '';
  let serviceKey = (staticSupabaseServiceKey || process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_KEY || '').trim();
  if (serviceKey === 'undefined' || serviceKey === 'null') serviceKey = '';
  let anonKey = (staticSupabaseAnonKey || process.env.SUPABASE_ANON_KEY || '').trim();
  if (anonKey === 'undefined' || anonKey === 'null') anonKey = '';
  const key = privileged ? (serviceKey || anonKey) : (anonKey || serviceKey);
  return { url, key, serviceKey, anonKey };
}

function supabaseRequest(pathname, method = 'GET', body = null, extraHeaders = {}, privileged = true) {
  const { url, key } = getSupabaseConfig(privileged);

  if (!url || !key) {
    if (isProduction()) {
      return Promise.reject(new Error(`Faltan credenciales de Supabase en producción (${privileged ? 'SUPABASE_SERVICE_ROLE_KEY' : 'SUPABASE_ANON_KEY'})`));
    }
    return Promise.resolve({ status: 0, error: 'No Supabase credentials configured' });
  }

  return new Promise((resolve, reject) => {
    try {
      const fullUrl = new URL(pathname, url);
      const headers = {
        'apikey': key,
        'Content-Type': 'application/json',
        ...extraHeaders
      };
      // Las claves nuevas de Supabase (sb_publishable_/sb_secret_) no son JWT:
      // solo deben enviarse en la cabecera 'apikey', nunca como Bearer.
      if (key.startsWith('eyJ')) {
        headers['Authorization'] = `Bearer ${key}`;
      }

      const transport = fullUrl.protocol === 'http:' ? http : https;
      const req = transport.request(fullUrl, { method, headers, timeout: 8000 }, (res) => {
        let data = '';
        res.on('data', chunk => (data += chunk));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, data: data ? JSON.parse(data) : null, raw: data });
          } catch (e) {
            resolve({ status: res.statusCode, raw: data });
          }
        });
      });

      req.on('timeout', () => {
        req.destroy(new Error('Timeout de conexión con Supabase (8s)'));
      });

      req.on('error', reject);
      if (body) req.write(JSON.stringify(body));
      req.end();
    } catch (e) {
      reject(e);
    }
  });
}

// ========================================================
// 2. CONFIGURACIÓN POSTGRESQL TCP (OPCIONAL)
// ========================================================
const rawConnectionString =
  process.env.DATABASE_URL ||
  process.env.POSTGRES_URL ||
  process.env.POSTGRES_PRISMA_URL ||
  process.env.POSTGRES_URL_NON_POOLING ||
  process.env.POSTGRESQL_URL ||
  process.env.POSTGRES_URI ||
  null;

let pgPool = null;
let lastDbError = null;

if (rawConnectionString && !rawConnectionString.startsWith('http') && !isTest) {
  try {
    const trimmed = rawConnectionString.trim().replace(/^['"]|['"]$/g, '');
    const cleanUri = trimmed.replace(/[?&]sslmode=[^&]+/g, '');
    const parsed = parse(cleanUri);
    delete parsed.sslmode;

    const isLocal = (parsed.host || '').includes('localhost') || (parsed.host || '').includes('127.0.0.1');

    // Validación estricta de certificados TLS por defecto
    const sslConfig = isLocal
      ? false
      : {
          rejectUnauthorized: process.env.PGSSL_REJECT_UNAUTHORIZED === 'false' ? false : true
        };

    pgPool = new Pool({
      ...parsed,
      ssl: sslConfig,
      connectionTimeoutMillis: 10000,
      idleTimeoutMillis: 30000,
      max: 3
    });

    pgPool.on('error', (err) => {
      console.error('[PostgreSQL Pool Warning]:', err.message);
      lastDbError = 'Error de conexión con PostgreSQL';
    });
  } catch (err) {
    lastDbError = 'Error de inicialización de PostgreSQL';
    pgPool = null;
  }
}

// ========================================================
// 3. ALMACENAMIENTO LOCAL EXCLUSIVO PARA DESARROLLO OFFLINE
// ========================================================
const DATA_DIR = isTest
  ? path.join(process.cwd(), 'data', 'test_isolated')
  : path.join(process.cwd(), 'data');
const RESERVAS_FILE = path.join(DATA_DIR, 'reservas.json');
const CARTA_FILE = path.join(DATA_DIR, 'carta.json');
const HOLIDAY_EVES_FILE = path.join(DATA_DIR, 'holiday_eves.json');

let memoryReservas = null;
let memoryCarta = null;
let memoryClosedDates = [];
let closedDatesTableReady = true;
let memoryHolidayEves = null;
let holidayEvesTableReady = true;

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    } catch (e) {}
  }
}

function readLocalJson(filePath, memoryFallback) {
  try {
    if (fs.existsSync(filePath)) {
      const content = fs.readFileSync(filePath, 'utf8');
      return JSON.parse(content);
    } else if (isTest) {
      const baseName = path.basename(filePath);
      const templatePath = path.join(process.cwd(), 'data', baseName);
      if (fs.existsSync(templatePath)) {
        const content = fs.readFileSync(templatePath, 'utf8');
        ensureDataDir();
        fs.writeFileSync(filePath, content, 'utf8');
        return JSON.parse(content);
      }
    }
  } catch (e) {
    console.warn(`[Storage Local] Lectura:`, e.message);
  }
  return memoryFallback || [];
}

function writeLocalJson(filePath, data, setMemoryCallback) {
  setMemoryCallback(data);
  try {
    ensureDataDir();
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
  } catch (e) {
    try {
      const tmpPath = path.join('/tmp', path.basename(filePath));
      fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
    } catch (errTmp) {}
  }
}

const db = {
  isCloudDb() {
    const { url, key } = getSupabaseConfig(true);
    return Boolean((url && key) || pgPool);
  },

  getProviderName() {
    const { url: provUrl, key: provKey } = getSupabaseConfig(true);
    if (provUrl && provKey) return 'Supabase Cloud (REST API)';
    if (pgPool) return 'PostgreSQL TCP Pool';
    return isProduction() ? 'Sin base de datos configurada' : 'Local JSON / Memoria (Desarrollo)';
  },

  getLastError() {
    return lastDbError;
  },

  areClosedDatesReady() {
    return closedDatesTableReady;
  },

  async getClosedDates(fromDate = null) {
    const dateFilter = fromDate ? `?date=gte.${encodeURIComponent(fromDate)}&select=date,reason,created_at&order=date.asc` : '?select=date,reason,created_at&order=date.asc';

    const { url: sbUrl, key: sbKey } = getSupabaseConfig(true);
    if (sbUrl && sbKey) {
      const result = await supabaseRequest(`/rest/v1/closed_dates${dateFilter}`, 'GET', null, {}, true);
      if (result.status === 200 && Array.isArray(result.data)) {
        closedDatesTableReady = true;
        return result.data;
      }
      if (result.status === 404 && ['PGRST205', '42P01'].includes(result.data?.code)) {
        // Allows deploying the code before the owner applies the accompanying SQL.
        closedDatesTableReady = false;
        return [];
      }
      throw new Error('CLOSED_DATES_QUERY_FAILED');
    }

    if (pgPool) {
      try {
        const params = fromDate ? [fromDate] : [];
        const result = await pgPool.query(
          `SELECT date, reason, created_at FROM closed_dates${fromDate ? ' WHERE date >= $1' : ''} ORDER BY date ASC`,
          params
        );
        closedDatesTableReady = true;
        return result.rows || [];
      } catch (err) {
        if (err.code === '42P01') {
          closedDatesTableReady = false;
          return [];
        }
        throw err;
      }
    }

    if (isProduction()) throw new Error('No hay base de datos disponible para consultar los días sin reservas.');
    closedDatesTableReady = true;
    return memoryClosedDates
      .filter(item => !fromDate || item.date >= fromDate)
      .sort((a, b) => a.date.localeCompare(b.date));
  },

  async getClosedDate(date) {
    const rows = await this.getClosedDates(date);
    return rows.find(item => item.date === date) || null;
  },

  async createClosedDate(date, reason) {
    const record = { date, reason };
    const { url: sbUrl, key: sbKey } = getSupabaseConfig(true);
    if (sbUrl && sbKey) {
      const result = await supabaseRequest('/rest/v1/closed_dates', 'POST', record, { Prefer: 'return=representation' }, true);
      if (result.status === 201 && Array.isArray(result.data) && result.data[0]) return result.data[0];
      if (result.status === 409) throw new Error('CLOSED_DATE_EXISTS');
      if (result.status === 404 && ['PGRST205', '42P01'].includes(result.data?.code)) {
        closedDatesTableReady = false;
        throw new Error('CLOSED_DATES_TABLE_MISSING');
      }
      throw new Error('CLOSED_DATE_CREATE_FAILED');
    }
    if (pgPool) {
      try {
        const result = await pgPool.query(
          'INSERT INTO closed_dates (date, reason) VALUES ($1, $2) RETURNING date, reason, created_at',
          [date, reason]
        );
        return result.rows[0];
      } catch (err) {
        if (err.code === '23505') throw new Error('CLOSED_DATE_EXISTS');
        if (err.code === '42P01') throw new Error('CLOSED_DATES_TABLE_MISSING');
        throw err;
      }
    }
    if (isProduction()) throw new Error('No hay base de datos disponible para guardar días sin reservas.');
    if (memoryClosedDates.some(item => item.date === date)) throw new Error('CLOSED_DATE_EXISTS');
    const created = { ...record, created_at: new Date().toISOString() };
    memoryClosedDates.push(created);
    return created;
  },

  async deleteClosedDate(date) {
    const { url: sbUrl, key: sbKey } = getSupabaseConfig(true);
    if (sbUrl && sbKey) {
      const result = await supabaseRequest(
        `/rest/v1/closed_dates?date=eq.${encodeURIComponent(date)}`,
        'DELETE', null, { Prefer: 'return=representation' }, true
      );
      if ((result.status === 200 || result.status === 204) && Array.isArray(result.data)) return result.data.length > 0;
      if (result.status === 404 && ['PGRST205', '42P01'].includes(result.data?.code)) {
        closedDatesTableReady = false;
        throw new Error('CLOSED_DATES_TABLE_MISSING');
      }
      throw new Error('CLOSED_DATE_DELETE_FAILED');
    }
    if (pgPool) {
      try {
        const result = await pgPool.query('DELETE FROM closed_dates WHERE date = $1 RETURNING date', [date]);
        return result.rowCount > 0;
      } catch (err) {
        if (err.code === '42P01') throw new Error('CLOSED_DATES_TABLE_MISSING');
        throw err;
      }
    }
    if (isProduction()) throw new Error('No hay base de datos disponible para eliminar días sin reservas.');
    const before = memoryClosedDates.length;
    memoryClosedDates = memoryClosedDates.filter(item => item.date !== date);
    return memoryClosedDates.length < before;
  },

  areHolidayEvesReady() {
    return holidayEvesTableReady;
  },

  async getHolidayEves(fromDate = null) {
    const dateFilter = fromDate
      ? `?date=gte.${encodeURIComponent(fromDate)}&select=date,label,created_at&order=date.asc`
      : '?select=date,label,created_at&order=date.asc';

    const { url: sbUrl, key: sbKey } = getSupabaseConfig(true);
    if (sbUrl && sbKey) {
      const result = await supabaseRequest(`/rest/v1/holiday_eves${dateFilter}`, 'GET', null, {}, true);
      if (result.status === 200 && Array.isArray(result.data)) {
        holidayEvesTableReady = true;
        return result.data;
      }
      if (result.status === 404 && ['PGRST205', '42P01'].includes(result.data?.code)) {
        holidayEvesTableReady = false;
        return [];
      }
      throw new Error('HOLIDAY_EVES_QUERY_FAILED');
    }

    if (pgPool) {
      try {
        const params = fromDate ? [fromDate] : [];
        const result = await pgPool.query(
          `SELECT date::text AS date, label, created_at FROM holiday_eves${fromDate ? ' WHERE date >= $1' : ''} ORDER BY date ASC`,
          params
        );
        holidayEvesTableReady = true;
        return result.rows || [];
      } catch (err) {
        if (err.code === '42P01') {
          holidayEvesTableReady = false;
          return [];
        }
        throw err;
      }
    }

    if (isProduction()) throw new Error('No hay base de datos disponible para consultar las vísperas de festivo.');
    holidayEvesTableReady = true;
    const localItems = readLocalJson(HOLIDAY_EVES_FILE, memoryHolidayEves || []);
    return localItems
      .filter(item => !fromDate || item.date >= fromDate)
      .sort((a, b) => a.date.localeCompare(b.date));
  },

  async createHolidayEve(date, label = 'Víspera de festivo') {
    const cleanLabel = (typeof label === 'string' && label.trim()) ? label.trim().slice(0, 160) : 'Víspera de festivo';
    const record = { date, label: cleanLabel };
    const { url: sbUrl, key: sbKey } = getSupabaseConfig(true);
    if (sbUrl && sbKey) {
      const result = await supabaseRequest('/rest/v1/holiday_eves', 'POST', record, { Prefer: 'return=representation' }, true);
      if (result.status === 201 && Array.isArray(result.data) && result.data[0]) return result.data[0];
      if (result.status === 409) throw new Error('HOLIDAY_EVE_EXISTS');
      if (result.status === 404 && ['PGRST205', '42P01'].includes(result.data?.code)) {
        holidayEvesTableReady = false;
        throw new Error('HOLIDAY_EVES_TABLE_MISSING');
      }
      throw new Error('HOLIDAY_EVE_CREATE_FAILED');
    }
    if (pgPool) {
      try {
        const result = await pgPool.query(
          'INSERT INTO holiday_eves (date, label) VALUES ($1, $2) RETURNING date::text AS date, label, created_at',
          [date, cleanLabel]
        );
        return result.rows[0];
      } catch (err) {
        if (err.code === '23505') throw new Error('HOLIDAY_EVE_EXISTS');
        if (err.code === '42P01') throw new Error('HOLIDAY_EVES_TABLE_MISSING');
        throw err;
      }
    }
    if (isProduction()) throw new Error('No hay base de datos disponible para guardar vísperas de festivo.');
    const localItems = readLocalJson(HOLIDAY_EVES_FILE, memoryHolidayEves || []);
    if (localItems.some(item => item.date === date)) throw new Error('HOLIDAY_EVE_EXISTS');
    const created = { ...record, created_at: new Date().toISOString() };
    const next = [...localItems, created].sort((a, b) => a.date.localeCompare(b.date));
    writeLocalJson(HOLIDAY_EVES_FILE, next, (d) => { memoryHolidayEves = d; });
    return created;
  },

  async updateHolidayEve(oldDate, newDate, label = 'Víspera de festivo') {
    const cleanLabel = (typeof label === 'string' && label.trim()) ? label.trim().slice(0, 160) : 'Víspera de festivo';
    const { url: sbUrl, key: sbKey } = getSupabaseConfig(true);
    if (sbUrl && sbKey) {
      const payload = newDate !== oldDate ? { date: newDate, label: cleanLabel } : { label: cleanLabel };
      const result = await supabaseRequest(
        `/rest/v1/holiday_eves?date=eq.${encodeURIComponent(oldDate)}`,
        'PATCH',
        payload,
        { Prefer: 'return=representation' },
        true
      );
      if (result.status === 200 && Array.isArray(result.data)) return result.data[0] || null;
      if (result.status === 409) throw new Error('HOLIDAY_EVE_EXISTS');
      if (result.status === 404 && ['PGRST205', '42P01'].includes(result.data?.code)) {
        holidayEvesTableReady = false;
        throw new Error('HOLIDAY_EVES_TABLE_MISSING');
      }
      throw new Error('HOLIDAY_EVE_UPDATE_FAILED');
    }
    if (pgPool) {
      try {
        const result = await pgPool.query(
          'UPDATE holiday_eves SET date = $2, label = $3 WHERE date = $1 RETURNING date::text AS date, label, created_at',
          [oldDate, newDate, cleanLabel]
        );
        return result.rows[0] || null;
      } catch (err) {
        if (err.code === '23505') throw new Error('HOLIDAY_EVE_EXISTS');
        if (err.code === '42P01') throw new Error('HOLIDAY_EVES_TABLE_MISSING');
        throw err;
      }
    }
    if (isProduction()) throw new Error('No hay base de datos disponible para actualizar vísperas de festivo.');
    const localItems = readLocalJson(HOLIDAY_EVES_FILE, memoryHolidayEves || []);
    const idx = localItems.findIndex(item => item.date === oldDate);
    if (idx === -1) return null;
    if (newDate !== oldDate && localItems.some(item => item.date === newDate)) {
      throw new Error('HOLIDAY_EVE_EXISTS');
    }
    const updated = { ...localItems[idx], date: newDate, label: cleanLabel };
    const next = localItems.map((item, i) => i === idx ? updated : item).sort((a, b) => a.date.localeCompare(b.date));
    writeLocalJson(HOLIDAY_EVES_FILE, next, (d) => { memoryHolidayEves = d; });
    return updated;
  },

  async deleteHolidayEve(date) {
    const { url: sbUrl, key: sbKey } = getSupabaseConfig(true);
    if (sbUrl && sbKey) {
      const result = await supabaseRequest(
        `/rest/v1/holiday_eves?date=eq.${encodeURIComponent(date)}`,
        'DELETE', null, { Prefer: 'return=representation' }, true
      );
      if ((result.status === 200 || result.status === 204) && Array.isArray(result.data)) return result.data.length > 0;
      if (result.status === 404 && ['PGRST205', '42P01'].includes(result.data?.code)) {
        holidayEvesTableReady = false;
        throw new Error('HOLIDAY_EVES_TABLE_MISSING');
      }
      throw new Error('HOLIDAY_EVE_DELETE_FAILED');
    }
    if (pgPool) {
      try {
        const result = await pgPool.query('DELETE FROM holiday_eves WHERE date = $1 RETURNING date', [date]);
        return result.rowCount > 0;
      } catch (err) {
        if (err.code === '42P01') throw new Error('HOLIDAY_EVES_TABLE_MISSING');
        throw err;
      }
    }
    if (isProduction()) throw new Error('No hay base de datos disponible para eliminar vísperas de festivo.');
    const localItems = readLocalJson(HOLIDAY_EVES_FILE, memoryHolidayEves || []);
    const next = localItems.filter(item => item.date !== date);
    if (next.length === localItems.length) return false;
    writeLocalJson(HOLIDAY_EVES_FILE, next, (d) => { memoryHolidayEves = d; });
    return true;
  },

  /**
   * Diagnóstico seguro sin exponer claves enmascaradas ni URLs sensibles
   */
  async testCloudConnection() {
    const { url: sbUrl, key: sbKey } = getSupabaseConfig(true);
    if (sbUrl && sbKey) {
      try {
        const sbRes = await supabaseRequest(
          '/rest/v1/reservations?select=count',
          'GET',
          null,
          { 'Prefer': 'count=exact', 'Range-Unit': 'items' },
          true
        );

        if (sbRes.status === 200 || sbRes.status === 206) {
          lastDbError = null;
          return {
            ok: true,
            provider: 'Supabase Cloud (REST)',
            tableReady: true
          };
        } else if (sbRes.status === 404 && sbRes.data?.code === 'PGRST205') {
          lastDbError = "Falta crear la tabla 'reservations' en Supabase.";
          return {
            ok: false,
            provider: 'Supabase Cloud (REST)',
            tableReady: false,
            error: "Falta crear la tabla 'reservations' en Supabase. Ejecute el script SQL correspondiente."
          };
        } else {
          lastDbError = 'Error de conexión con la base de datos Supabase';
          return {
            ok: false,
            provider: 'Supabase Cloud',
            error: 'No se pudo comunicar con el servicio de base de datos.'
          };
        }
      } catch (e) {
        lastDbError = 'Fallo en la conexión segura con Supabase';
        return { ok: false, provider: 'Supabase Cloud', error: 'Error de red o conexión.' };
      }
    }

    if (pgPool) {
      try {
        const client = await pgPool.connect();
        try {
          await client.query('SELECT count(*) as count FROM reservations');
          lastDbError = null;
          return {
            ok: true,
            provider: 'PostgreSQL TCP',
            tableReady: true
          };
        } finally {
          client.release();
        }
      } catch (err) {
        lastDbError = 'Error de consulta en PostgreSQL TCP';
        return { ok: false, provider: 'PostgreSQL TCP', error: 'Fallo al verificar tabla en PostgreSQL' };
      }
    }

    return {
      ok: false,
      error: 'No se han configurado credenciales de base de datos en el servidor.'
    };
  },

  async getReservations(filters = {}) {
    // 1. Supabase REST API (Privilegiado: service_role)
    const { url: sbUrl, key: sbKey } = getSupabaseConfig(true);
    if (sbUrl && sbKey) {
      try {
        let queryParams = ['select=*', 'order=date.desc,time.asc,id.desc'];
        if (filters.status && filters.status !== 'all') {
          queryParams.push(`status=eq.${encodeURIComponent(filters.status)}`);
        }
        if (filters.date) {
          queryParams.push(`date=eq.${encodeURIComponent(filters.date)}`);
        }
        if (filters.search) {
          const q = encodeURIComponent(filters.search.replace(/[^a-zA-Z0-9@. _-]/g, ''));
          queryParams.push(`or=(name.ilike.*${q}*,phone.like.*${q}*,code.ilike.*${q}*)`);
        }

        const sbRes = await supabaseRequest(`/rest/v1/reservations?${queryParams.join('&')}`, 'GET', null, {}, true);
        if (sbRes.status === 200 && Array.isArray(sbRes.data)) {
          lastDbError = null;
          return sbRes.data;
        } else {
          lastDbError = 'Error consultando reservas en Supabase';
          console.error('[DB Error] getReservations Supabase:', sbRes.data || sbRes.status);
          if (isProduction()) {
            throw new Error('DATABASE_QUERY_FAILED');
          }
        }
      } catch (err) {
        lastDbError = 'Fallo de consulta en base de datos';
        console.error('[DB Error] getReservations:', err.message);
        if (isProduction()) {
          throw err;
        }
      }
    }

    // 2. PostgreSQL TCP
    if (pgPool) {
      try {
        let query = 'SELECT * FROM reservations WHERE 1=1';
        const params = [];
        let idx = 1;

        if (filters.status && filters.status !== 'all') {
          query += ` AND status = $${idx++}`;
          params.push(filters.status);
        }
        if (filters.date) {
          query += ` AND date = $${idx++}`;
          params.push(filters.date);
        }
        if (filters.search) {
          query += ` AND (LOWER(name) LIKE $${idx} OR phone LIKE $${idx} OR LOWER(code) LIKE $${idx})`;
          params.push(`%${filters.search.toLowerCase()}%`);
          idx++;
        }
        query += ' ORDER BY date DESC, time ASC, id DESC';

        const res = await pgPool.query(query, params);
        if (res && res.rows) {
          return res.rows;
        }
      } catch (err) {
        lastDbError = 'Error consultando reservas en Postgres';
        if (isProduction()) throw err;
      }
    }

    // 3. En producción, NUNCA leer de JSON local/memoria como si fuera la BD real
    if (isProduction()) {
      throw new Error('No hay base de datos disponible para consultar reservas en producción.');
    }

    // Fallback local exclusivamente en desarrollo offline
    let list = readLocalJson(RESERVAS_FILE, memoryReservas);
    if (!memoryReservas) memoryReservas = list;

    if (filters.status && filters.status !== 'all') {
      list = list.filter(r => r.status === filters.status);
    }
    if (filters.date) {
      list = list.filter(r => r.date === filters.date);
    }
    if (filters.search) {
      const q = filters.search.toLowerCase();
      list = list.filter(r =>
        (r.name && r.name.toLowerCase().includes(q)) ||
        (r.phone && r.phone.includes(q)) ||
        (r.code && r.code.toLowerCase().includes(q))
      );
    }

    return list.sort((a, b) => {
      const cmpDate = (b.date || '').localeCompare(a.date || '');
      if (cmpDate !== 0) return cmpDate;
      return (b.time || '').localeCompare(a.time || '');
    });
  },

  async createReservation(data) {
    const code = data.code || `BDH-${Math.floor(1000 + Math.random() * 9000)}`;
    const record = {
      code,
      name: data.name,
      phone: data.phone,
      email: data.email || null,
      date: data.date,
      time: data.time,
      guests: Number(data.guests) || 2,
      zone: data.zone || 'indiferente',
      notes: data.notes || null,
      status: data.status || (Number(data.guests) > 4 ? 'pending' : 'confirmed'),
      admin_notes: data.admin_notes || null,
      created_at: new Date().toISOString()
    };

    // 1. Guardar en Supabase REST API (con service_role para garantizar persistencia)
    const { url: sbUrl, key: sbKey } = getSupabaseConfig(true);
    if (sbUrl && sbKey) {
      try {
        const payload = {
          code: record.code,
          name: record.name,
          phone: record.phone,
          email: record.email,
          date: record.date,
          time: record.time,
          guests: record.guests,
          zone: record.zone,
          notes: record.notes,
          status: record.status,
          admin_notes: record.admin_notes
        };

        const sbRes = await supabaseRequest('/rest/v1/reservations', 'POST', payload, {
          'Prefer': 'return=representation'
        }, true);

        if (sbRes.status === 201 && Array.isArray(sbRes.data) && sbRes.data[0]) {
          const saved = sbRes.data[0];
          saved.isCloudDb = true;
          saved.provider = 'Supabase Cloud';
          return saved;
        } else {
          const errMsg = sbRes.data?.message || sbRes.raw || `HTTP ${sbRes.status}`;
          lastDbError = 'Error guardando reserva en Supabase';
          console.error('[DB Error] createReservation Supabase:', errMsg);
          if (isProduction()) {
            throw new Error('PERSISTENCE_FAILED');
          }
        }
      } catch (err) {
        lastDbError = 'Fallo de conexión persistiendo reserva';
        console.error('[DB Error] createReservation exception:', err.message);
        if (isProduction()) {
          throw err;
        }
      }
    }

    // 2. Guardar en PostgreSQL TCP si está configurado
    if (pgPool) {
      try {
        const res = await pgPool.query(
          `INSERT INTO reservations (code, name, phone, email, date, time, guests, zone, notes, status, admin_notes)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
           RETURNING *`,
          [record.code, record.name, record.phone, record.email, record.date, record.time, record.guests, record.zone, record.notes, record.status, record.admin_notes]
        );
        if (res && res.rows && res.rows[0]) {
          const saved = res.rows[0];
          saved.isCloudDb = true;
          saved.provider = 'PostgreSQL TCP';
          return saved;
        }
      } catch (err) {
        lastDbError = 'Error de inserción en PostgreSQL';
        console.error('[DB Error] pgPool createReservation:', err.message);
        if (isProduction()) {
          throw err;
        }
      }
    }

    // 3. En producción, JAMÁS simular éxito con memoria/JSON efímero
    if (isProduction()) {
      throw new Error('No se pudo persistir la reserva en la base de datos.');
    }

    // Fallback local exclusivamente en desarrollo offline
    const all = await this.getReservations({});
    const newId = `res_${Date.now()}`;
    const newRes = { id: newId, ...record, isCloudDb: false, provider: 'Local Fallback' };
    all.unshift(newRes);
    writeLocalJson(RESERVAS_FILE, all, (v) => { memoryReservas = v; });
    return newRes;
  },

  async updateReservation(id, updates) {
    // Lista blanca estricta de campos modificables
    const allowedFields = ['status', 'admin_notes', 'zone', 'guests', 'date', 'time', 'notes'];
    const sanitizedUpdates = {};
    for (const key of Object.keys(updates)) {
      if (allowedFields.includes(key) && updates[key] !== undefined) {
        sanitizedUpdates[key] = updates[key];
      }
    }

    if (Object.keys(sanitizedUpdates).length === 0) {
      return null;
    }

    const { url: sbUrl, key: sbKey } = getSupabaseConfig(true);
    if (sbUrl && sbKey) {
      try {
        const isNumeric = !isNaN(Number(id));
        const filterParam = isNumeric ? `id=eq.${id}` : `code=eq.${encodeURIComponent(id)}`;
        const sbRes = await supabaseRequest(
          `/rest/v1/reservations?${filterParam}`,
          'PATCH',
          sanitizedUpdates,
          { 'Prefer': 'return=representation' },
          true
        );

        if ((sbRes.status === 200 || sbRes.status === 204) && Array.isArray(sbRes.data) && sbRes.data.length > 0) {
          return sbRes.data[0];
        }
        if (sbRes.status === 200 && Array.isArray(sbRes.data) && sbRes.data.length === 0) {
          return null; // Registro no encontrado
        }
      } catch (err) {
        console.error('[DB Error] updateReservation Supabase:', err.message);
        if (isProduction()) throw err;
      }
    }

    if (pgPool) {
      try {
        const fields = [];
        const values = [];
        let idx = 1;
        for (const [key, val] of Object.entries(sanitizedUpdates)) {
          fields.push(`${key} = $${idx++}`);
          values.push(val);
        }
        if (fields.length > 0) {
          values.push(id);
          const query = `UPDATE reservations SET ${fields.join(', ')} WHERE id = $${idx} OR code = $${idx} RETURNING *`;
          const res = await pgPool.query(query, values);
          if (res && res.rows && res.rows[0]) return res.rows[0];
        }
      } catch (err) {
        if (isProduction()) throw err;
      }
    }

    if (isProduction()) {
      return null;
    }

    const all = await this.getReservations({});
    const idx = all.findIndex(r => String(r.id) === String(id) || r.code === id);
    if (idx === -1) return null;

    all[idx] = { ...all[idx], ...sanitizedUpdates, updated_at: new Date().toISOString() };
    writeLocalJson(RESERVAS_FILE, all, (v) => { memoryReservas = v; });
    return all[idx];
  },

  async deleteReservation(id) {
    const { url: sbUrl, key: sbKey } = getSupabaseConfig(true);
    if (sbUrl && sbKey) {
      try {
        const isNumeric = !isNaN(Number(id));
        const filterParam = isNumeric ? `id=eq.${id}` : `code=eq.${encodeURIComponent(id)}`;
        const sbRes = await supabaseRequest(
          `/rest/v1/reservations?${filterParam}`,
          'DELETE',
          null,
          { 'Prefer': 'return=representation' },
          true
        );

        if ((sbRes.status === 200 || sbRes.status === 204) && Array.isArray(sbRes.data) && sbRes.data.length > 0) {
          return true;
        }
        if (sbRes.status === 200 && Array.isArray(sbRes.data) && sbRes.data.length === 0) {
          return false; // Registro no existía
        }
      } catch (err) {
        console.error('[DB Error] deleteReservation Supabase:', err.message);
        if (isProduction()) throw err;
      }
    }

    if (pgPool) {
      try {
        const res = await pgPool.query('DELETE FROM reservations WHERE id = $1 OR code = $1 RETURNING *', [id]);
        return res && res.rowCount > 0;
      } catch (err) {
        if (isProduction()) throw err;
      }
    }

    if (isProduction()) {
      return false;
    }

    const all = await this.getReservations({});
    const initialLen = all.length;
    const filtered = all.filter(r => String(r.id) !== String(id) && r.code !== id);
    if (filtered.length !== initialLen) {
      writeLocalJson(RESERVAS_FILE, filtered, (v) => { memoryReservas = v; });
      return true;
    }
    return false;
  },

  async getStats() {
    const all = await this.getReservations({});
    const todayStr = new Date().toISOString().split('T')[0];

    return {
      total: all.length,
      pending: all.filter(r => r.status === 'pending').length,
      confirmed: all.filter(r => r.status === 'confirmed').length,
      cancelled: all.filter(r => r.status === 'cancelled').length,
      todayCount: all.filter(r => r.date === todayStr && r.status !== 'cancelled').length,
      todayGuests: all.filter(r => r.date === todayStr && r.status !== 'cancelled').reduce((acc, cur) => acc + (Number(cur.guests) || 0), 0),
      isCloudDb: this.isCloudDb(),
      provider: this.getProviderName()
    };
  },

  async getMenuItems() {
    const { url: sbCartaUrl } = getSupabaseConfig(false);
    if (sbCartaUrl) {
      try {
        const sbRes = await supabaseRequest(
          '/rest/v1/menu_items?select=*&order=category,id',
          'GET',
          null,
          {},
          false // Consulta pública
        );
        if (sbRes.status === 200 && Array.isArray(sbRes.data) && sbRes.data.length > 0) {
          return sbRes.data;
        }
      } catch (err) {
        console.warn('[DB Info] getMenuItems Supabase fallback to local:', err.message);
      }
    }

    let items = readLocalJson(CARTA_FILE, memoryCarta);
    if (!memoryCarta) memoryCarta = items;
    return items;
  },

  async updateMenuItem(id, updates) {
    const allowed = ['name', 'price', 'category', 'description', 'image', 'badge', 'available'];
    const sanitized = {};
    for (const k of Object.keys(updates)) {
      if (allowed.includes(k) && updates[k] !== undefined) {
        sanitized[k] = updates[k];
      }
    }

    if (Object.keys(sanitized).length === 0) return null;

    const { url: sbUrl, key: sbKey } = getSupabaseConfig(true);
    if (sbUrl && sbKey) {
      try {
        const sbRes = await supabaseRequest(
          `/rest/v1/menu_items?id=eq.${encodeURIComponent(id)}`,
          'PATCH',
          sanitized,
          { 'Prefer': 'return=representation' },
          true
        );
        if ((sbRes.status === 200 || sbRes.status === 204) && Array.isArray(sbRes.data) && sbRes.data[0]) {
          return sbRes.data[0];
        }
      } catch (err) {
        console.error('[DB Error] updateMenuItem Supabase:', err.message);
        if (isProduction()) throw err;
      }
    }

    if (isProduction()) {
      return null;
    }

    const items = await this.getMenuItems();
    const idx = items.findIndex(i => i.id === id);
    if (idx === -1) return null;

    items[idx] = { ...items[idx], ...sanitized };
    writeLocalJson(CARTA_FILE, items, (v) => { memoryCarta = v; });
    return items[idx];
  },

  async createMenuItem(data) {
    const baseSlug = (data.name || 'item')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '');
    const id = data.id || `${baseSlug || 'producto'}-${Date.now().toString().slice(-5)}`;

    const category = (data.category && typeof data.category === 'string') ? data.category.trim() : 'Cócteles';
    const price = Number(data.price) || 0;
    const badge = data.badge ? String(data.badge).trim().slice(0, 50) : null;
    const description = data.description ? String(data.description).trim().slice(0, 500) : '';
    const available = data.available !== undefined ? Boolean(data.available) : true;
    const image = data.image ? String(data.image).trim().slice(0, 500) : '';

    const record = {
      id,
      category,
      name: String(data.name).trim().slice(0, 120),
      description,
      price,
      badge,
      image,
      available,
      created_at: new Date().toISOString()
    };

    const { url: sbUrl, key: sbKey } = getSupabaseConfig(true);
    if (sbUrl && sbKey) {
      try {
        const sbRes = await supabaseRequest(
          '/rest/v1/menu_items',
          'POST',
          record,
          { 'Prefer': 'return=representation' },
          true
        );
        if (sbRes.status === 201 && Array.isArray(sbRes.data) && sbRes.data[0]) {
          return sbRes.data[0];
        } else {
          console.error('[DB Error] createMenuItem Supabase:', sbRes.data || sbRes.status);
          if (isProduction()) throw new Error('MENU_ITEM_CREATION_FAILED');
        }
      } catch (err) {
        console.error('[DB Error] createMenuItem exception:', err.message);
        if (isProduction()) throw err;
      }
    }

    if (isProduction()) {
      throw new Error('No se pudo crear el producto en la base de datos.');
    }

    const items = await this.getMenuItems();
    items.push(record);
    writeLocalJson(CARTA_FILE, items, (v) => { memoryCarta = v; });
    return record;
  },

  async deleteMenuItem(id) {
    const { url: sbUrl, key: sbKey } = getSupabaseConfig(true);
    if (sbUrl && sbKey) {
      try {
        const sbRes = await supabaseRequest(
          `/rest/v1/menu_items?id=eq.${encodeURIComponent(id)}`,
          'DELETE',
          null,
          { 'Prefer': 'return=representation' },
          true
        );
        if ((sbRes.status === 200 || sbRes.status === 204) && Array.isArray(sbRes.data) && sbRes.data.length > 0) {
          return true;
        }
        if (sbRes.status === 200 && Array.isArray(sbRes.data) && sbRes.data.length === 0) {
          return false;
        }
      } catch (err) {
        console.error('[DB Error] deleteMenuItem Supabase:', err.message);
        if (isProduction()) throw err;
      }
    }

    if (isProduction()) {
      return false;
    }

    const items = await this.getMenuItems();
    const filtered = items.filter(i => String(i.id) !== String(id));
    if (filtered.length !== items.length) {
      writeLocalJson(CARTA_FILE, filtered, (v) => { memoryCarta = v; });
      return true;
    }

    return false;
  },

  // ========================================================
  // 4. REVOCACIÓN DE TOKENS DE SESIÓN (VULN-02 - FAIL-CLOSED)
  // ========================================================
  async isTokenRevoked(tokenHash) {
    if (!tokenHash) return false;

    // 1. Persistencia compartida en Supabase
    const { url: sbUrl, key: sbKey } = getSupabaseConfig(true);
    if (sbUrl && sbKey) {
      try {
        const sbRes = await supabaseRequest(
          `/rest/v1/revoked_tokens?token_hash=eq.${encodeURIComponent(tokenHash)}&select=token_hash`,
          'GET',
          null,
          {},
          true
        );
        if (sbRes.status === 200 && Array.isArray(sbRes.data)) {
          return sbRes.data.length > 0;
        }
        // FAIL-CLOSED: Si la tabla no existe (404) o hay error HTTP (5xx, 4xx),
        // se deniega la autenticación administrativa por seguridad
        const errorMsg = sbRes.status === 404
          ? 'Tabla revoked_tokens no existe en Supabase (migración SQL pendiente)'
          : `Error en servicio de revocación Supabase (HTTP ${sbRes.status})`;
        console.error(`[Seguridad Revocación] Fallo de consulta: ${errorMsg}`);
        const err = new Error(errorMsg);
        err.status = 503;
        err.code = 'REVOCATION_CHECK_FAILED';
        throw err;
      } catch (err) {
        if (err.code === 'REVOCATION_CHECK_FAILED') throw err;
        console.error('[Seguridad Revocación] Fallo de conexión con Supabase:', err.message);
        const netErr = new Error('No se puede verificar el estado de revocación en la base de datos centralizada.');
        netErr.status = 503;
        netErr.code = 'REVOCATION_SERVICE_UNAVAILABLE';
        throw netErr;
      }
    }

    // 2. Persistencia PostgreSQL directo
    if (pgPool) {
      try {
        const res = await pgPool.query('SELECT token_hash FROM revoked_tokens WHERE token_hash = $1', [tokenHash]);
        return res.rows.length > 0;
      } catch (e) {
        console.error('[Seguridad Revocación] Error en consulta PostgreSQL:', e.message);
        const pgErr = new Error('Fallo al consultar tabla de revocación en PostgreSQL.');
        pgErr.status = 503;
        pgErr.code = 'REVOCATION_CHECK_FAILED';
        throw pgErr;
      }
    }

    // 3. Almacenamiento local aislado para tests y modo offline sin base de datos cloud
    const localRevoked = readLocalJson(path.join(DATA_DIR, 'revoked_tokens.json'), []);
    return localRevoked.some(r => r.token_hash === tokenHash);
  },

  async revokeToken(tokenHash, expiresAtIso = null) {
    if (!tokenHash) return false;
    const expiresAt = expiresAtIso || new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString();
    const record = {
      token_hash: tokenHash,
      revoked_at: new Date().toISOString(),
      expires_at: expiresAt
    };

    const { url: sbUrl, key: sbKey } = getSupabaseConfig(true);
    if (sbUrl && sbKey) {
      try {
        const sbRes = await supabaseRequest(
          '/rest/v1/revoked_tokens',
          'POST',
          record,
          { 'Prefer': 'return=minimal' },
          true
        );
        if (sbRes.status === 201 || sbRes.status === 200 || sbRes.status === 204) {
          return true;
        }
        console.error(`[Seguridad Revocación] Error al registrar revocación en Supabase (HTTP ${sbRes.status})`);
        return false;
      } catch (err) {
        console.error('[Seguridad Revocación] Fallo de red al revocar en Supabase:', err.message);
        return false;
      }
    }

    if (pgPool) {
      try {
        await pgPool.query(
          'INSERT INTO revoked_tokens (token_hash, expires_at) VALUES ($1, $2) ON CONFLICT (token_hash) DO NOTHING',
          [tokenHash, expiresAt]
        );
        return true;
      } catch (e) {
        console.error('[Seguridad Revocación] Error al insertar en PostgreSQL:', e.message);
        return false;
      }
    }

    // Almacenamiento local aislado
    const file = path.join(DATA_DIR, 'revoked_tokens.json');
    const localRevoked = readLocalJson(file, []);
    if (!localRevoked.some(r => r.token_hash === tokenHash)) {
      localRevoked.push(record);
      writeLocalJson(file, localRevoked, () => {});
    }
    return true;
  }
};

module.exports = db;
module.exports.supabaseRequest = supabaseRequest;
