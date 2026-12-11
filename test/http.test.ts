import http from 'node:http';
import type { AddressInfo } from 'node:net';
import handler from '../src/handler';
import { closeDb, ensure } from '../src/db';
import { describeDb } from './helpers';

describeDb('HTTP API', () => {
  let server: http.Server;
  let base = '';

  beforeAll(async () => {
    await ensure();
    server = http.createServer((req, res) => void handler(req, res));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    await new Promise((r) => server.close(r));
    await closeDb();
  });

  const call = async (method: string, path: string, opts: { body?: unknown; token?: string } = {}) => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (opts.token) headers.authorization = 'Bearer ' + opts.token;
    const res = await fetch(base + path, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
    const text = await res.text();
    return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
  };

  const signup = async () => {
    const email = 'u' + Date.now() + Math.random().toString(16).slice(2) + '@test.demo';
    const r = await call('POST', '/api/admin/signup', { body: { name: 'Test', email } });
    expect(r.status).toBe(201);
    return { email, session: r.body.session as string, key: r.body.api_key as string };
  };

  it('signs up, then meters calls with rate-limit headers', async () => {
    const { key } = await signup();
    const r = await call('GET', '/api/v1/ping', { token: key });
    expect(r.status).toBe(200);
    expect(r.headers.get('x-ratelimit-limit')).toBe('60');
    expect(r.headers.get('x-ratelimit-remaining')).toBe('59');
    expect(r.headers.get('x-quota-remaining')).toBe('999');
  });

  it('refuses a second workspace for the same email with 409', async () => {
    const { email } = await signup();
    expect((await call('POST', '/api/admin/signup', { body: { name: 'Again', email } })).status).toBe(409);
  });

  it('transforms text through POST /api/v1/transform', async () => {
    const { key } = await signup();
    const ok = await call('POST', '/api/v1/transform', { token: key, body: { text: 'Rate Limits', op: 'slug' } });
    expect(ok.body).toMatchObject({ op: 'slug', output: 'rate-limits' });
    expect((await call('POST', '/api/v1/transform', { token: key, body: { text: 'x', op: 'shout' } })).status).toBe(400);
  });

  it('answers 401 without a key and 429 with retry-after past the limit', async () => {
    expect((await call('GET', '/api/v1/ping')).status).toBe(401);
    const { session } = await signup();
    const created = await call('POST', '/api/admin/keys', { token: session, body: { name: 'tiny', rate_limit: 2 } });
    const k = created.body.api_key as string;
    await call('GET', '/api/v1/ping', { token: k });
    await call('GET', '/api/v1/ping', { token: k });
    const over = await call('GET', '/api/v1/ping', { token: k });
    expect(over.status).toBe(429);
    expect(Number(over.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(over.body.error).toBe('rate_limited');
  });

  it('rotating a key revokes the old one', async () => {
    const { session } = await signup();
    const me = await call('GET', '/api/admin/me', { token: session });
    const oldId = me.body.keys[0].id as string;
    const created = await call('POST', '/api/admin/keys', { token: session, body: { name: 'r' } });
    const rot = await call('POST', `/api/admin/keys/${created.body.key.id}/rotate`, { token: session });
    expect(rot.status).toBe(201);
    expect((await call('GET', '/api/v1/ping', { token: created.body.api_key })).body.error).toBe('key_revoked');
    expect((await call('GET', '/api/v1/ping', { token: rot.body.api_key })).status).toBe(200);
    expect(oldId).toBeTruthy();
  });

  it('keeps the console behind a session and keys inside their workspace', async () => {
    expect((await call('GET', '/api/admin/me')).status).toBe(401);
    const a = await signup();
    const b = await signup();
    const bKeys = (await call('GET', '/api/admin/me', { token: b.session })).body.keys;
    expect((await call('POST', `/api/admin/keys/${bKeys[0].id}/revoke`, { token: a.session })).status).toBe(404);
  });

  it('bursts past the limit from the console', async () => {
    const { session } = await signup();
    const created = await call('POST', '/api/admin/keys', { token: session, body: { name: 'b', rate_limit: 5 } });
    const burst = await call('POST', `/api/admin/keys/${created.body.key.id}/burst`, { token: session, body: { api_key: created.body.api_key, count: 8 } });
    expect(burst.body).toMatchObject({ ok: 5, limited: 3 });
  });
});
