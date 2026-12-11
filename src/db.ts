import crypto from 'node:crypto';
import { Pool } from 'pg';

export const CONN = process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.DATABASE_URL_UNPOOLED;

/** Hosted Postgres needs TLS; a local server usually has none. */
export function sslFor(conn: string | undefined): false | { rejectUnauthorized: false } {
  if (!conn) return false;
  if (/sslmode=disable/.test(conn) || /@(localhost|127\.0\.0\.1)(:\d+)?\//.test(conn)) return false;
  return { rejectUnauthorized: false };
}

let pool: Pool | null = null;
export const db = (): Pool =>
  pool || (pool = new Pool({ connectionString: CONN, ssl: sslFor(CONN), max: 3, idleTimeoutMillis: 8000, connectionTimeoutMillis: 8000 }));

export async function closeDb(): Promise<void> {
  const p = pool;
  pool = null;
  ready = null;
  if (p) await p.end();
}

export const rid = (prefix: string): string => prefix + '_' + crypto.randomBytes(8).toString('hex');
/** Keys are stored and looked up by their SHA-256 hash, never in plain text. */
export const sha = (s: string): string => crypto.createHash('sha256').update(s).digest('hex');

let ready: Promise<void> | null = null;
export const ensure = (): Promise<void> =>
  (ready = ready || init().catch((e: unknown) => { ready = null; throw e; }));

export async function init(): Promise<void> {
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
  const n = await c.query<{ n: number }>('select count(*)::int as n from tenants');
  if (n.rows[0].n === 0) await seed();
}

export async function seed(): Promise<void> {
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
  const rows: (string | number | Date | null)[][] = [];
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
    const vals: string[] = [];
    const args: (string | number | Date | null)[] = [];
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
