import { db, sha } from './db';
import type { Headers } from './http';

export interface ApiKey {
  id: string;
  tenant_id: string;
  name: string;
  prefix: string;
  hash: string;
  rate_limit: number;
  monthly_quota: number;
  demo_plaintext: string | null;
  revoked_at: Date | null;
  last_used_at: Date | null;
  created_at: Date;
}

export type ConsumeResult =
  | { ok: true; key: ApiKey; hits: number; used: number; headers: Headers }
  | { ok: false; status: 401; code: 'invalid_key' | 'key_revoked'; message: string; key?: undefined; headers?: undefined; retryAfter?: undefined }
  | { ok: false; status: 429; code: 'rate_limited' | 'quota_exceeded'; message: string; key: ApiKey; headers: Headers; retryAfter?: number };

/** Start of the fixed one-minute window that `d` falls in. */
export function minuteWindow(d: Date = new Date()): Date {
  const t = new Date(d);
  t.setUTCSeconds(0, 0);
  return t;
}

/** First day of the UTC month that `d` falls in. */
export const monthKey = (d: Date = new Date()): Date => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));

/** Seconds until the window that started at `windowStart` ends, at least 1. */
export const retryAfter = (windowStart: Date, now: Date): number =>
  Math.max(1, Math.ceil((windowStart.getTime() + 60000 - now.getTime()) / 1000));

/**
 * Meter one call for a raw key. Each counter is incremented and read in a
 * single upsert, so parallel requests cannot both see a count under the
 * limit. Calls refused by the rate limit do not count against the quota.
 * `now` is a parameter so tests can move between windows.
 */
export async function consume(rawKey: string, path: string, now: Date = new Date()): Promise<ConsumeResult> {
  const c = db();
  const k = await c.query<ApiKey>('select * from api_keys where hash = $1', [sha(rawKey)]);
  if (k.rowCount === 0) return { ok: false, status: 401, code: 'invalid_key', message: 'Unknown API key.' };
  const key = k.rows[0];
  if (key.revoked_at) return { ok: false, status: 401, code: 'key_revoked', message: 'This key was revoked.' };

  const win = minuteWindow(now);
  const rw = await c.query<{ hits: number }>(
    `insert into rate_windows (key_id, window_start, hits) values ($1,$2,1)
     on conflict (key_id, window_start) do update set hits = rate_windows.hits + 1 returning hits`,
    [key.id, win.toISOString()]);
  const hits = rw.rows[0].hits;
  const rateHeaders: Headers = {
    'x-ratelimit-limit': key.rate_limit,
    'x-ratelimit-remaining': Math.max(0, key.rate_limit - hits),
    'x-ratelimit-reset': Math.ceil((win.getTime() + 60000) / 1000),
  };

  if (hits > key.rate_limit) {
    const retry = retryAfter(win, now);
    await logReq(key, path, 429, 0, 'rate_limited');
    return { ok: false, status: 429, code: 'rate_limited', message: 'Rate limit exceeded for this key.', retryAfter: retry, headers: { ...rateHeaders, 'retry-after': retry }, key };
  }

  const month = monthKey(now);
  const qm = await c.query<{ hits: number }>(
    `insert into quota_months (key_id, month, hits) values ($1,$2,1)
     on conflict (key_id, month) do update set hits = quota_months.hits + 1 returning hits`,
    [key.id, month.toISOString().slice(0, 10)]);
  const used = qm.rows[0].hits;
  const quotaHeaders: Headers = {
    'x-quota-limit': key.monthly_quota,
    'x-quota-remaining': Math.max(0, key.monthly_quota - used),
    'x-quota-reset': new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 1)).toISOString().slice(0, 10),
  };

  if (used > key.monthly_quota) {
    await logReq(key, path, 429, 0, 'quota_exceeded');
    return { ok: false, status: 429, code: 'quota_exceeded', message: 'Monthly quota exhausted for this key.', headers: { ...rateHeaders, ...quotaHeaders }, key };
  }

  await c.query('update api_keys set last_used_at = now() where id = $1', [key.id]);
  return { ok: true, key, hits, used, headers: { ...rateHeaders, ...quotaHeaders } };
}

export async function logReq(key: ApiKey, path: string, status: number, latency: number, note: string | null): Promise<void> {
  try {
    await db().query(
      `insert into request_log (tenant_id,key_id,key_name,method,path,status,latency_ms,note) values ($1,$2,$3,'GET',$4,$5,$6,$7)`,
      [key.tenant_id, key.id, key.name, path, status, latency, note || null]);
  } catch { /* logging must never break the request */ }
}
