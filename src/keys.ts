import crypto from 'node:crypto';
import { db, rid, sha } from './db';
import type { ApiKey } from './limits';

export interface Tenant { id: string; name: string; email: string; plan: string; session_token: string | null }

export async function tenantFor(session: string): Promise<Tenant | null> {
  const r = await db().query<Tenant>('select * from tenants where session_token=$1', [session]);
  return r.rows[0] || null;
}

/** Issue a key. Only its hash and a short prefix are stored; the plaintext is returned once. */
export async function newKey(tenantId: string, name: string, rate: number, quota: number): Promise<{ plaintext: string; key: ApiKey }> {
  const plaintext = 'kl_live_' + crypto.randomBytes(16).toString('hex');
  const r = await db().query<ApiKey>(
    `insert into api_keys (id,tenant_id,name,prefix,hash,rate_limit,monthly_quota) values ($1,$2,$3,$4,$5,$6,$7) returning *`,
    [rid('key'), tenantId, name, plaintext.slice(0, 16), sha(plaintext), rate, quota]);
  return { plaintext, key: r.rows[0] };
}

export const publicKey = (k: ApiKey) => ({
  id: k.id, name: k.name, prefix: k.prefix, rate_limit: k.rate_limit, monthly_quota: k.monthly_quota,
  revoked: !!k.revoked_at, created_at: k.created_at, last_used_at: k.last_used_at, demo_plaintext: k.demo_plaintext || null,
});

export async function overview(tenant: Tenant) {
  const c = db();
  const keys = await c.query<ApiKey & { minute_hits: number; month_hits: number }>(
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
