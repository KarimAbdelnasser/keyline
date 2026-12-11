import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { CONN, db, ensure, rid } from './db';
import { bearer, clampInt, readBody, send } from './http';
import { consume, logReq, type ApiKey } from './limits';
import { newKey, overview, publicKey, tenantFor } from './keys';
import { transform } from './transform';

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url || '/', 'http://local');
  const p = url.pathname.replace(/\/+$/, '') || '/';
  const method = req.method || 'GET';
  if (method === 'OPTIONS') return send(res, 204, {});

  // public API (key auth)
  if (p === '/api/v1/ping' || p === '/api/v1/transform' || p === '/api/v1/usage') {
    const started = Date.now();
    const raw = bearer(req.headers.authorization);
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
    if ('error' in out) return send(res, 400, out, r.headers);
    return send(res, 200, { ...out, key: r.key.prefix, ms: latency }, r.headers);
  }

  // admin
  if (p === '/api/admin/demo' && method === 'POST') {
    const t = await db().query<{ session_token: string }>(`select session_token from tenants where id = 'ten_demo'`);
    return send(res, 200, { session: t.rows[0].session_token, tenant: 'Northwind Labs' });
  }
  if (p === '/api/admin/signup' && method === 'POST') {
    const b = await readBody(req);
    if (!b.name || !b.email) return send(res, 400, { error: 'invalid_request', message: 'name and email are required.' });
    const tenantId = rid('ten');
    const token = 'sess_' + crypto.randomBytes(16).toString('hex');
    try {
      await db().query('insert into tenants (id,name,email,session_token) values ($1,$2,$3,$4)', [tenantId, String(b.name), String(b.email), token]);
    } catch (e) {
      if (String((e as { code?: unknown }).code) === '23505') return send(res, 409, { error: 'email_taken', message: 'That email already has a workspace.' });
      throw e;
    }
    const { plaintext } = await newKey(tenantId, 'Default key', 60, 1000);
    return send(res, 201, { session: token, api_key: plaintext, message: 'Store the key now. It is not shown again.' });
  }

  const session = bearer(req.headers.authorization);
  const tenant = session ? await tenantFor(session) : null;
  if (!tenant) {
    if (p.startsWith('/api/admin/')) return send(res, 401, { error: 'unauthorized', message: 'Sign in to the console.' });
    return send(res, 404, { error: 'not_found', message: 'No route for ' + method + ' ' + p });
  }

  if (p === '/api/admin/me' && method === 'GET') return send(res, 200, await overview(tenant));

  if (p === '/api/admin/keys' && method === 'POST') {
    const b = await readBody(req);
    const rate = clampInt(b.rate_limit, 1, 100000, 60);
    const quota = clampInt(b.monthly_quota, 1, 10000000, 1000);
    const { plaintext, key } = await newKey(tenant.id, String(b.name || 'New key').slice(0, 60), rate, quota);
    return send(res, 201, { key: publicKey(key), api_key: plaintext });
  }

  const m = p.match(/^\/api\/admin\/keys\/([^/]+)(\/[a-z]+)?$/);
  if (m) {
    const id = m[1];
    const action = m[2] || '';
    const k = await db().query<ApiKey>('select * from api_keys where id=$1 and tenant_id=$2', [id, tenant.id]);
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
      const results: number[] = [];
      for (let i = 0; i < n; i++) {
        const r = await consume(String(b.api_key || ''), '/v1/transform');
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

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    if (!CONN) return send(res, 503, { error: 'database_unavailable', message: 'DATABASE_URL is not configured.' });
    await ensure();
    await handle(req, res);
  } catch (e) {
    console.error('handler error', e);
    send(res, 500, { error: 'internal_error', message: String((e as Error).message || e) });
  }
}
