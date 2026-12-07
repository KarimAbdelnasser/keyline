'use strict';
const crypto = require('crypto');
const { Pool } = require('pg');

const CONN = process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.DATABASE_URL_UNPOOLED;

let pool = null;
function db() {
  if (!pool) {
    pool = new Pool({ connectionString: CONN, ssl: { rejectUnauthorized: false }, max: 3, idleTimeoutMillis: 8000, connectionTimeoutMillis: 8000 });
  }
  return pool;
}

let ready = null;
function ensure() {
  if (!ready) ready = init().catch((e) => { ready = null; throw e; });
  return ready;
}

async function init() {
  const c = db();
  await c.query(`
    create table if not exists tenants (
      id text primary key,
      name text not null,
      email text not null unique,
      plan text not null default 'free',
      session_token text unique,
      created_at timestamptz not null default now()
    );
    create table if not exists api_keys (
      id text primary key,
      tenant_id text not null references tenants(id) on delete cascade,
      name text not null,
      prefix text not null,
      hash text not null unique,
      rate_limit integer not null default 60,
      monthly_quota integer not null default 1000,
      demo_plaintext text,
      revoked_at timestamptz,
      last_used_at timestamptz,
      created_at timestamptz not null default now()
    );
    create table if not exists rate_windows (
      key_id text not null,
      window_start timestamptz not null,
      hits integer not null default 0,
      primary key (key_id, window_start)
    );
    create table if not exists quota_months (
      key_id text not null,
      month date not null,
      hits integer not null default 0,
      primary key (key_id, month)
    );
    create table if not exists request_log (
      id bigserial primary key,
      tenant_id text not null,
      key_id text,
      key_name text,
      ts timestamptz not null default now(),
      method text,
      path text,
      status integer,
      latency_ms integer,
      note text
    );
    create index if not exists request_log_tenant_ts on request_log (tenant_id, ts desc);
  `);
  const n = await c.query('select count(*)::int as n from tenants');
  if (n.rows[0].n === 0) await seed();
}

const rid = (p) => p + '_' + crypto.randomBytes(8).toString('hex');
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const fmtKey = (raw) => raw.slice(0, 16) + '...' + raw.slice(-4);

async function seed() {
  const c = db();
  const tenantId = 'ten_demo';
  const token = 'sess_demo_' + crypto.randomBytes(12).toString('hex');
  await c.query(`insert into tenants (id,name,email,plan,session_token) values ($1,$2,$3,'growth',$4) on conflict (id) do nothing`,
    [tenantId, 'Northwind Labs', 'ops@northwind.demo', token]);
  const specs = [
    { id: 'key_prod', name: 'Production', rate: 60, quota: 20000, plain: 'kl_live_prod000000000000000000000001' },
    { id: 'key_mobile', name: 'Mobile app', rate: 20, quota: 5000, plain: 'kl_live_mob0000000000000000000000002' },
    { id: 'key_partner', name: 'Partner sandbox', rate: 5, quota: 200, plain: 'kl_live_part000000000000000000000003' },
  ];
  for (const s of specs) {
    await c.query(
      `insert into api_keys (id,tenant_id,name,prefix,hash,rate_limit,monthly_quota,demo_plaintext,created_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8, now() - interval '9 days') on conflict (id) do nothing`,
      [s.id, tenantId, s.name, s.plain.slice(0, 16), sha(s.plain), s.rate, s.quota, s.plain]);
  }
  // synthetic history: 24h of traffic, hourly buckets
  const rows = [];
  const now = Date.now();
  for (let h = 47; h >= 0; h--) {
    for (const s of specs) {
      const base = s.id === 'key_prod' ? 120 : s.id === 'key_mobile' ? 45 : 8;
      const vol = Math.max(1, Math.round(base * (0.6 + Math.random() * 0.8)));
      for (let i = 0; i < vol; i++) {
        const ts = new Date(now - h * 3600e3 - Math.random() * 3600e3);
        const bad = Math.random() < (s.id === 'key_partner' ? 0.18 : 0.03);
        rows.push([tenantId, s.id, s.name, ts, bad ? 429 : 200, 6 + Math.floor(Math.random() * 40), bad ? 'rate_limited' : null]);
      }
    }
  }
  for (let i = 0; i < rows.length; i += 500) {
    const chunk = rows.slice(i, i + 500);
    const vals = [];
    const args = [];
    chunk.forEach((r, j) => {
      const o = j * 7;
      vals.push(`($${o + 1},$${o + 2},$${o + 3},$${o + 4},'GET','/v1/transform',$${o + 5},$${o + 6},$${o + 7})`);
      args.push(r[0], r[1], r[2], r[3], r[4], r[5], r[6]);
    });
    await c.query(`insert into request_log (tenant_id,key_id,key_name,ts,method,path,status,latency_ms,note) values ${vals.join(',')}`, args);
  }
  const monthStart = new Date(); monthStart.setUTCDate(1); monthStart.setUTCHours(0, 0, 0, 0);
  for (const s of specs) {
    const used = s.id === 'key_prod' ? 8140 : s.id === 'key_mobile' ? 1912 : 168;
    await c.query(`insert into quota_months (key_id,month,hits) values ($1,$2,$3) on conflict do nothing`, [s.id, monthStart.toISOString().slice(0, 10), used]);
  }
}

// ---------- helpers ----------
function send(res, status, body, headers) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-headers', 'authorization,content-type,idempotency-key');
  res.setHeader('access-control-allow-methods', 'GET,POST,PATCH,DELETE,OPTIONS');
  if (headers) for (const [k, v] of Object.entries(headers)) if (v !== undefined && v !== null) res.setHeader(k, String(v));
  res.end(JSON.stringify(body, null, 2));
}
function readBody(req) {
  return new Promise((resolve) => {
    let d = '';
    req.on('data', (c) => { d += c; if (d.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}); } catch { resolve({}); } });
  });
}
const bearer = (req) => {
  const h = req.headers.authorization || '';
  const m = h.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
};
const minuteWindow = (d = new Date()) => {
  const t = new Date(d);
  t.setUTCSeconds(0, 0);
  return t;
};
const monthKey = (d = new Date()) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));

// ---------- limiter ----------
// Returns { ok, status, code, headers, window, quota }
async function consume(rawKey, path) {
  const c = db();
  const hash = sha(rawKey);
  const k = await c.query('select * from api_keys where hash = $1', [hash]);
  if (k.rowCount === 0) return { ok: false, status: 401, code: 'invalid_key', message: 'Unknown API key.' };
  const key = k.rows[0];
  if (key.revoked_at) return { ok: false, status: 401, code: 'key_revoked', message: 'This key was revoked.' };

  const win = minuteWindow();
  const rw = await c.query(
    `insert into rate_windows (key_id, window_start, hits) values ($1,$2,1)
     on conflict (key_id, window_start) do update set hits = rate_windows.hits + 1 returning hits`,
    [key.id, win.toISOString()]);
  const hits = rw.rows[0].hits;
  const resetAt = new Date(win.getTime() + 60000);
  const rateHeaders = {
    'x-ratelimit-limit': key.rate_limit,
    'x-ratelimit-remaining': Math.max(0, key.rate_limit - hits),
    'x-ratelimit-reset': Math.ceil(resetAt.getTime() / 1000),
  };

  if (hits > key.rate_limit) {
    const retry = Math.max(1, Math.ceil((resetAt.getTime() - Date.now()) / 1000));
    await logReq(key, path, 429, 0, 'rate_limited');
    return { ok: false, status: 429, code: 'rate_limited', message: 'Rate limit exceeded for this key.', retryAfter: retry, headers: { ...rateHeaders, 'retry-after': retry }, key };
  }

  const mkey = monthKey().toISOString().slice(0, 10);
  const qm = await c.query(
    `insert into quota_months (key_id, month, hits) values ($1,$2,1)
     on conflict (key_id, month) do update set hits = quota_months.hits + 1 returning hits`,
    [key.id, mkey]);
  const used = qm.rows[0].hits;
  const quotaHeaders = {
    'x-quota-limit': key.monthly_quota,
    'x-quota-remaining': Math.max(0, key.monthly_quota - used),
    'x-quota-reset': new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 1)).toISOString().slice(0, 10),
  };

  if (used > key.monthly_quota) {
    await logReq(key, path, 429, 0, 'quota_exceeded');
    return { ok: false, status: 429, code: 'quota_exceeded', message: 'Monthly quota exhausted for this key.', headers: { ...rateHeaders, ...quotaHeaders }, key };
  }

  await c.query('update api_keys set last_used_at = now() where id = $1', [key.id]);
  return { ok: true, key, hits, used, headers: { ...rateHeaders, ...quotaHeaders } };
}

async function logReq(key, path, status, latency, note) {
  try {
    await db().query(
      `insert into request_log (tenant_id,key_id,key_name,method,path,status,latency_ms,note) values ($1,$2,$3,'GET',$4,$5,$6,$7)`,
      [key.tenant_id, key.id, key.name, path, status, latency, note || null]);
  } catch (e) { /* logging must never break the request */ }
}

// ---------- routes ----------
async function handle(req, res) {
  const url = new URL(req.url, 'http://local');
  const p = url.pathname.replace(/\/+$/, '') || '/';
  const method = req.method || 'GET';
  if (method === 'OPTIONS') return send(res, 204, {});

  // public API (key auth)
  if (p === '/api/v1/ping' || p === '/api/v1/transform' || p === '/api/v1/usage') {
    const started = Date.now();
    const raw = bearer(req);
    if (!raw) return send(res, 401, { error: 'missing_key', message: 'Send Authorization: Bearer <api key>.' });
    const r = await consume(raw, p);
    if (!r.ok) return send(res, r.status, { error: r.code, message: r.message, retry_after: r.retryAfter }, r.headers);
    const latency = Date.now() - started;
    await logReq(r.key, p, 200, latency, null);
    if (p === '/api/v1/ping') {
      return send(res, 200, {
        ok: true,
        tenant: { id: r.key.tenant_id, key_name: r.key.name, key_prefix: r.key.prefix },
        rate: { limit: r.key.rate_limit, used: r.hits, remaining: Math.max(0, r.key.rate_limit - r.hits), window_seconds: 60 },
        quota: { limit: r.key.monthly_quota, used: r.used, remaining: Math.max(0, r.key.monthly_quota - r.used) },
      }, r.headers);
    }
    if (p === '/api/v1/usage') {
      return send(res, 200, { rate_used_this_minute: r.hits, rate_limit: r.key.rate_limit, month_used: r.used, monthly_quota: r.key.monthly_quota }, r.headers);
    }
    const body = await readBody(req);
    const out = transform(body.text, body.op);
    if (out.error) return send(res, 400, out, r.headers);
    return send(res, 200, { ...out, key: r.key.prefix, ms: latency }, r.headers);
  }

  // admin
  if (p === '/api/admin/demo' && method === 'POST') {
    const t = await db().query(`select session_token from tenants where id = 'ten_demo'`);
    return send(res, 200, { session: t.rows[0].session_token, tenant: 'Northwind Labs' });
  }
  if (p === '/api/admin/signup' && method === 'POST') {
    const b = await readBody(req);
    if (!b.name || !b.email) return send(res, 400, { error: 'invalid_request', message: 'name and email are required.' });
    const tenantId = rid('ten');
    const token = 'sess_' + crypto.randomBytes(16).toString('hex');
    try {
      await db().query('insert into tenants (id,name,email,session_token) values ($1,$2,$3,$4)', [tenantId, b.name, b.email, token]);
    } catch (e) {
      return send(res, 409, { error: 'email_taken', message: 'That email already has a workspace.' });
    }
    const { plaintext } = await newKey(tenantId, 'Default key', 60, 1000);
    return send(res, 201, { session: token, api_key: plaintext, message: 'Store the key now. It is not shown again.' });
  }

  const session = bearer(req);
  const tenant = session ? await tenantFor(session) : null;
  if (p.startsWith('/api/admin/') && !tenant) return send(res, 401, { error: 'unauthorized', message: 'Sign in to the console.' });

  if (p === '/api/admin/me' && method === 'GET') return send(res, 200, await overview(tenant));

  if (p === '/api/admin/keys' && method === 'POST') {
    const b = await readBody(req);
    const rate = clampInt(b.rate_limit, 1, 100000, 60);
    const quota = clampInt(b.monthly_quota, 1, 10000000, 1000);
    const { plaintext, key } = await newKey(tenant.id, (b.name || 'New key').slice(0, 60), rate, quota);
    return send(res, 201, { key: publicKey(key), api_key: plaintext });
  }

  let m = p.match(/^\/api\/admin\/keys\/([^/]+)(\/[a-z]+)?$/);
  if (m) {
    const id = m[1];
    const action = m[2] || '';
    const k = await db().query('select * from api_keys where id=$1 and tenant_id=$2', [id, tenant.id]);
    if (k.rowCount === 0) return send(res, 404, { error: 'not_found', message: 'No such key in this workspace.' });
    const key = k.rows[0];
    if (action === '/revoke' && method === 'POST') {
      await db().query('update api_keys set revoked_at = now() where id=$1', [id]);
      return send(res, 200, { ok: true, revoked: id });
    }
    if (action === '/rotate' && method === 'POST') {
      await db().query('update api_keys set revoked_at = now() where id=$1', [id]);
      const { plaintext, key: nk } = await newKey(tenant.id, key.name + ' (rotated)', key.rate_limit, key.monthly_quota);
      return send(res, 201, { key: publicKey(nk), api_key: plaintext, replaced: id });
    }
    if (action === '/limits' && method === 'PATCH') {
      const b = await readBody(req);
      const rate = clampInt(b.rate_limit, 1, 100000, key.rate_limit);
      const quota = clampInt(b.monthly_quota, 1, 10000000, key.monthly_quota);
      await db().query('update api_keys set rate_limit=$2, monthly_quota=$3 where id=$1', [id, rate, quota]);
      return send(res, 200, { ok: true, rate_limit: rate, monthly_quota: quota });
    }
    if (action === '/burst' && method === 'POST') {
      const b = await readBody(req);
      const n = clampInt(b.count, 1, 200, 25);
      const results = [];
      for (let i = 0; i < n; i++) {
        const r = await consume(b.api_key || '', '/v1/transform');
        results.push(r.ok ? 200 : r.status);
        if (r.ok) await logReq(r.key, '/v1/transform', 200, 3, 'burst');
      }
      return send(res, 200, { key_id: id, requested: n, results, ok: results.filter((s) => s === 200).length, limited: results.filter((s) => s !== 200).length });
    }
  }

  if (p === '/api/admin/log' && method === 'GET') {
    const limit = clampInt(url.searchParams.get('limit'), 1, 200, 40);
    const r = await db().query('select ts,key_name,path,status,latency_ms,note from request_log where tenant_id=$1 order by ts desc limit $2', [tenant.id, limit]);
    return send(res, 200, { rows: r.rows });
  }

  if (p === '/api/admin/series' && method === 'GET') {
    const r = await db().query(
      `select date_trunc('hour', ts) as bucket,
              count(*) filter (where status = 200)::int as ok,
              count(*) filter (where status <> 200)::int as limited
       from request_log where tenant_id=$1 and ts > now() - interval '24 hours'
       group by 1 order by 1`, [tenant.id]);
    return send(res, 200, { buckets: r.rows });
  }

  if (p === '/api/admin/reset' && method === 'POST') {
    if (tenant.id !== 'ten_demo') return send(res, 403, { error: 'demo_only', message: 'Reset is only available on the demo workspace.' });
    await db().query(`delete from rate_windows where key_id in (select id from api_keys where tenant_id=$1)`, [tenant.id]);
    await db().query(`delete from quota_months where key_id in (select id from api_keys where tenant_id=$1)`, [tenant.id]);
    return send(res, 200, { ok: true, message: 'Usage counters cleared.' });
  }

  return send(res, 404, { error: 'not_found', message: 'No route for ' + method + ' ' + p });
}

function clampInt(v, min, max, dflt) {
  const n = parseInt(v, 10);
  if (Number.isNaN(n)) return dflt;
  return Math.min(max, Math.max(min, n));
}

function transform(text, op) {
  if (typeof text !== 'string' || !text.length) return { error: 'invalid_request', message: 'text is required.' };
  if (text.length > 2000) return { error: 'too_large', message: 'text is limited to 2000 characters.' };
  const o = op || 'upper';
  const map = {
    upper: () => text.toUpperCase(),
    lower: () => text.toLowerCase(),
    reverse: () => [...text].reverse().join(''),
    slug: () => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''),
    words: () => String(text.trim().split(/\s+/).length),
  };
  if (!map[o]) return { error: 'unknown_op', message: 'op must be one of ' + Object.keys(map).join(', ') };
  return { op: o, input_length: text.length, output: map[o]() };
}

async function tenantFor(session) {
  const r = await db().query('select * from tenants where session_token=$1', [session]);
  return r.rows[0] || null;
}

async function newKey(tenantId, name, rate, quota) {
  const plaintext = 'kl_live_' + crypto.randomBytes(16).toString('hex');
  const id = rid('key');
  const r = await db().query(
    `insert into api_keys (id,tenant_id,name,prefix,hash,rate_limit,monthly_quota) values ($1,$2,$3,$4,$5,$6,$7) returning *`,
    [id, tenantId, name, plaintext.slice(0, 16), sha(plaintext), rate, quota]);
  return { plaintext, key: r.rows[0] };
}

const publicKey = (k) => ({ id: k.id, name: k.name, prefix: k.prefix, rate_limit: k.rate_limit, monthly_quota: k.monthly_quota, revoked: !!k.revoked_at, created_at: k.created_at, last_used_at: k.last_used_at, demo_plaintext: k.demo_plaintext || null });

async function overview(tenant) {
  const c = db();
  const keys = await c.query(
    `select k.*,
       coalesce((select hits from rate_windows w where w.key_id=k.id and w.window_start = date_trunc('minute', now())),0)::int as minute_hits,
       coalesce((select hits from quota_months q where q.key_id=k.id and q.month = date_trunc('month', now())::date),0)::int as month_hits
     from api_keys k where k.tenant_id=$1 order by k.created_at asc`, [tenant.id]);
  const stats = await c.query(
    `select count(*) filter (where ts > now() - interval '24 hours')::int as requests_24h,
            count(*) filter (where status <> 200 and ts > now() - interval '24 hours')::int as limited_24h,
            coalesce(round(avg(latency_ms) filter (where ts > now() - interval '24 hours')),0)::int as avg_ms
     from request_log where tenant_id=$1`, [tenant.id]);
  const log = await c.query('select ts,key_name,path,status,latency_ms,note from request_log where tenant_id=$1 order by ts desc limit 12', [tenant.id]);
  return {
    tenant: { id: tenant.id, name: tenant.name, email: tenant.email, plan: tenant.plan },
    keys: keys.rows.map((k) => ({ ...publicKey(k), minute_hits: k.minute_hits, month_hits: k.month_hits })),
    stats: stats.rows[0],
    log: log.rows,
  };
}

module.exports = async (req, res) => {
  try {
    if (!CONN) return send(res, 503, { error: 'database_unavailable', message: 'DATABASE_URL is not configured.' });
    await ensure();
    await handle(req, res);
  } catch (e) {
    console.error('handler error', e);
    send(res, 500, { error: 'internal_error', message: String(e.message || e) });
  }
};
module.exports.transform = transform;
