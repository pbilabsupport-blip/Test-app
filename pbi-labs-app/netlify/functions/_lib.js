const { createClient } = require('@supabase/supabase-js');
const crypto = require('crypto');

function env(...names) {
  for (const name of names) {
    const value = process.env[name];
    if (value && String(value).trim()) return String(value).trim();
  }
  return '';
}

function json(statusCode, body) {
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store'
    },
    body: JSON.stringify(body)
  };
}

function readBody(event) {
  if (!event || !event.body) return {};
  const raw = event.isBase64Encoded
    ? Buffer.from(event.body, 'base64').toString('utf8')
    : event.body;
  try {
    return JSON.parse(raw);
  } catch (err) {
    const params = new URLSearchParams(raw);
    return Object.fromEntries(params.entries());
  }
}

function requirePost(event) {
  if (event.httpMethod && event.httpMethod !== 'POST') {
    return json(405, { error: 'Method Not Allowed', code: 'METHOD' });
  }
  return null;
}

function getSupabaseAdmin() {
  const url = env('SUPABASE_URL', 'REACT_APP_SUPABASE_URL');
  const key = env('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !key) {
    const error = new Error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY.');
    error.code = 'MISSING_CONFIG';
    throw error;
  }
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false }
  });
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

// Escape SQL LIKE wildcards so an email containing % or _ cannot match
// rows it does not belong to.
function escapeLike(value) {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// HMAC keyed by a server-only secret. Never fall back to a constant:
// without a pepper the hash could be brute-forced from a leaked database.
function hashOtp(code, licenseKey) {
  const pepper = env('OTP_PEPPER') || env('SUPABASE_SERVICE_ROLE_KEY');
  if (!pepper) {
    const error = new Error('Missing OTP_PEPPER for recovery-code hashing.');
    error.code = 'MISSING_CONFIG';
    throw error;
  }
  return crypto
    .createHmac('sha256', pepper)
    .update(`${String(licenseKey).trim()}:${String(code).trim()}`)
    .digest('hex');
}

function secretsMatch(a, b) {
  const left = crypto.createHash('sha256').update(String(a)).digest();
  const right = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(left, right);
}

// Fail closed: if the token is not configured, reject every ping so a
// missing variable can never let a forged webhook activate licenses.
function webhookAuthorized(event) {
  const secret = env('GUMROAD_WEBHOOK_TOKEN');
  if (!secret) return false;
  const query = (event.queryStringParameters && event.queryStringParameters.token) || '';
  const header = (event.headers && (event.headers['x-webhook-token'] || event.headers['X-Webhook-Token'])) || '';
  const provided = String(query || header).trim();
  if (!provided) return false;
  return secretsMatch(provided, secret);
}

async function postGumroadVerify(params) {
  const fetchImpl = global.fetch || require('node-fetch');
  const formBody = new URLSearchParams(params).toString();
  const response = await fetchImpl('https://api.gumroad.com/v2/licenses/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: formBody
  });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, data };
}

async function verifyWithGumroad(licenseKey) {
  const productId = env('GUMROAD_PRODUCT_ID');
  const productPermalink = env('GUMROAD_PRODUCT_PERMALINK');
  const cleanKey = String(licenseKey || '').trim();

  try {
    let lastResult = null;

    if (productId) {
      const res = await postGumroadVerify({
        product_id: productId,
        license_key: cleanKey,
        increment_uses_count: 'false'
      });
      if (res.data && res.data.success === true) return res.data;
      lastResult = res.data;
    }

    if (productPermalink) {
      const res = await postGumroadVerify({
        product_permalink: productPermalink,
        license_key: cleanKey,
        increment_uses_count: 'false'
      });
      if (res.data && res.data.success === true) return res.data;
      lastResult = res.data;
    }

    if (lastResult) {
      console.warn('Gumroad verification rejected:', lastResult);
      return lastResult;
    }

    return { success: false, networkError: true, error: 'Gumroad product configuration is missing.' };
  } catch (err) {
    console.error('Gumroad verification network error:', err);
    return { success: false, networkError: true, error: err.message };
  }
}

function isTruthy(value) {
  return value === true || value === 'true' || value === 1 || value === '1';
}

function isLicenseDead(data) {
  if (!data || data.success !== true) return true;
  const purchase = data.purchase || {};
  if (
    isTruthy(purchase.refunded) ||
    isTruthy(purchase.chargebacked) ||
    isTruthy(purchase.disputed) ||
    isTruthy(purchase.ended)
  ) {
    return true;
  }
  if (purchase.subscription_ended_at) {
    const ended = new Date(purchase.subscription_ended_at).getTime();
    if (!Number.isNaN(ended) && ended <= Date.now()) return true;
  }
  if (purchase.subscription_failed_at) return true;
  return false;
}

async function findLicense(supabase, licenseKey) {
  const { data, error } = await supabase
    .from('licenses')
    .select('*')
    .eq('license_key', String(licenseKey).trim())
    .limit(1);
  if (error) throw error;
  return (data && data[0]) || null;
}

async function findLicenseByEmail(supabase, email) {
  const normalized = normalizeEmail(email);
  const { data, error } = await supabase
    .from('licenses')
    .select('*')
    // Exact match, case-insensitive only: ilike treats % and _ as
    // wildcards, so a user-supplied email must be escaped first.
    .ilike('email', escapeLike(normalized))
    .order('created_at', { ascending: false });
  if (error) throw error;
  const rows = data || [];
  const active = rows.find((row) => row.is_active !== false && row.status !== 'inactive');
  return active || rows[0] || null;
}

async function saveLicense(supabase, { licenseKey, email, active }) {
  const existing = await findLicense(supabase, licenseKey);
  const row = {
    license_key: String(licenseKey).trim(),
    email: normalizeEmail(email || (existing && existing.email)),
    is_active: active,
    status: active ? 'active' : 'inactive',
    updated_at: new Date().toISOString()
  };
  if (!existing) {
    const { error } = await supabase.from('licenses').insert([row]);
    if (!error) return;
    if (!/column|schema cache/i.test(error.message || '')) throw error;
    const minimal = {
      license_key: row.license_key,
      email: row.email,
      is_active: row.is_active,
      status: row.status
    };
    const retry = await supabase.from('licenses').insert([minimal]);
    if (retry.error) throw retry.error;
    return;
  }
  const { error } = await supabase.from('licenses').update(row).eq('license_key', row.license_key);
  if (!error) return;
  if (!/column|schema cache/i.test(error.message || '')) throw error;
  const { updated_at, ...rest } = row;
  const retry = await supabase.from('licenses').update(rest).eq('license_key', row.license_key);
  if (retry.error) throw retry.error;
}

async function listSeats(supabase, licenseKey) {
  const { data, error } = await supabase
    .from('device_seats')
    .select('*')
    .eq('license_key', String(licenseKey).trim());
  if (error) throw error;
  return data || [];
}

async function insertSeat(supabase, row) {
  const attempts = [
    row,
    {
      license_key: row.license_key,
      email: row.email,
      device_id: row.device_id,
      last_ping: row.last_ping
    },
    {
      license_key: row.license_key,
      device_id: row.device_id,
      last_seen: row.last_seen
    }
  ];
  let lastError = null;
  for (const payload of attempts) {
    const { error } = await supabase.from('device_seats').insert([payload]);
    if (!error) return;
    lastError = error;
    if (!/column|schema cache/i.test(error.message || '')) throw error;
  }
  throw lastError;
}

async function touchSeat(supabase, licenseKey, deviceId) {
  const now = new Date().toISOString();
  const update = { last_ping: now, last_seen: now };
  let { error } = await supabase
    .from('device_seats')
    .update(update)
    .eq('license_key', licenseKey)
    .eq('device_id', deviceId);
  if (error && /column|schema cache/i.test(error.message || '')) {
    ({ error } = await supabase
      .from('device_seats')
      .update({ last_ping: now })
      .eq('license_key', licenseKey)
      .eq('device_id', deviceId));
  }
  if (error) throw error;
}

function daysUntil(dateStr) {
  if (!dateStr) return null;
  const today = new Date().toISOString().slice(0, 10);
  const due = Date.parse(`${String(dateStr).slice(0, 10)}T00:00:00Z`);
  const start = Date.parse(`${today}T00:00:00Z`);
  if (Number.isNaN(due) || Number.isNaN(start)) return null;
  return Math.round((due - start) / 86400000);
}

function buildReminderMessage({ tone, language, name, amount, nextDate, days }) {
  const isEs = language === 'es';
  const money = `$${Number(amount || 0).toFixed(2)}`;
  const when = days <= 0
    ? (isEs ? 'hoy' : 'today')
    : days === 1
      ? (isEs ? 'mañana' : 'tomorrow')
      : (isEs ? `en ${days} días` : `in ${days} days`);
  if (tone === 'gentle') {
    return isEs
      ? `Un recordatorio amable: ${name} (${money}) vence ${when} (${nextDate}).`
      : `A gentle reminder: ${name} (${money}) is due ${when} (${nextDate}).`;
  }
  if (tone === 'urgent') {
    return isEs
      ? `Atención: el pago de ${name} por ${money} vence ${when}. No lo dejes pasar.`
      : `Heads up: your ${name} payment of ${money} is due ${when}. Don't let it slip.`;
  }
  return isEs
    ? `Pago próximo: ${name} por ${money}, vence ${when}.`
    : `Upcoming payment: ${name} for ${money}, due ${when}.`;
}

async function assertReminderCaller(supabase, { email, accessToken, licenseKey }) {
  const normalized = normalizeEmail(email);
  if (!normalized) return null;

  if (accessToken) {
    const { data, error } = await supabase.auth.getUser(accessToken);
    if (error || !data || !data.user || !data.user.email) return null;
    if (data.user.email.toLowerCase() !== normalized) return null;
    return { email: normalized, tier: 'free' };
  }

  if (licenseKey) {
    const row = await findLicense(supabase, licenseKey);
    if (!row) return null;
    if (normalizeEmail(row.email) !== normalized) return null;
    if (row.is_active === false || row.status === 'inactive') return null;
    return { email: normalized, tier: 'pro' };
  }

  return null;
}

function publicError(error) {
  const code = error.code || 'SERVER';
  if (code === 'MISSING_CONFIG') {
    return json(500, { success: false, code, error: 'Server configuration is incomplete.' });
  }
  console.error(error);
  return json(500, { success: false, code: 'SERVER', error: 'Something went wrong. Try again.' });
}

module.exports = {
  env,
  json,
  readBody,
  requirePost,
  getSupabaseAdmin,
  normalizeEmail,
  escapeLike,
  escapeHtml,
  hashOtp,
  secretsMatch,
  webhookAuthorized,
  verifyWithGumroad,
  isLicenseDead,
  findLicense,
  findLicenseByEmail,
  saveLicense,
  listSeats,
  insertSeat,
  touchSeat,
  daysUntil,
  buildReminderMessage,
  assertReminderCaller,
  publicError
};
