import { closeDb, db, ensure, sha } from '../src/db';
import { consume } from '../src/limits';
import { describeDb, freshKey } from './helpers';

describeDb('limits against Postgres', () => {
  beforeAll(() => ensure());
  afterAll(() => closeDb());

  const at = new Date('2030-06-15T12:00:05Z');
  const later = (s: number) => new Date(at.getTime() + s * 1000);

  describe('rate limit', () => {
    it('allows rate_limit calls in a minute and answers 429 after', async () => {
      const { plaintext } = await freshKey(5, 1000);
      for (let i = 1; i <= 5; i++) {
        const r = await consume(plaintext, '/v1/ping', later(i));
        expect(r.ok).toBe(true);
        if (r.ok) expect(r.headers['x-ratelimit-remaining']).toBe(5 - i);
      }
      const over = await consume(plaintext, '/v1/ping', later(15));
      expect(over).toMatchObject({ ok: false, status: 429, code: 'rate_limited', retryAfter: 40 });
      expect(over.headers?.['retry-after']).toBe(40);
      expect(over.headers?.['x-ratelimit-remaining']).toBe(0);
    });

    it('counts correctly under concurrency: exactly rate_limit of 30 parallel calls pass', async () => {
      const { plaintext } = await freshKey(10, 1000);
      const results = await Promise.all(Array.from({ length: 30 }, () => consume(plaintext, '/v1/ping', at)));
      expect(results.filter((r) => r.ok)).toHaveLength(10);
      expect(results.filter((r) => !r.ok && r.code === 'rate_limited')).toHaveLength(20);
    });

    it('starts afresh in the next minute window', async () => {
      const { plaintext } = await freshKey(2, 1000);
      await consume(plaintext, '/v1/ping', at);
      await consume(plaintext, '/v1/ping', at);
      expect((await consume(plaintext, '/v1/ping', later(30))).ok).toBe(false);
      expect((await consume(plaintext, '/v1/ping', later(60))).ok).toBe(true);
    });

    it('keeps each key on its own counter', async () => {
      const a = await freshKey(1, 1000);
      const b = await freshKey(1, 1000);
      expect((await consume(a.plaintext, '/v1/ping', at)).ok).toBe(true);
      expect((await consume(a.plaintext, '/v1/ping', at)).ok).toBe(false);
      expect((await consume(b.plaintext, '/v1/ping', at)).ok).toBe(true);
    });
  });

  describe('monthly quota', () => {
    it('refuses calls past the quota with quota_exceeded', async () => {
      const { plaintext } = await freshKey(1000, 3);
      for (let i = 0; i < 3; i++) expect((await consume(plaintext, '/v1/ping', later(i))).ok).toBe(true);
      const over = await consume(plaintext, '/v1/ping', later(5));
      expect(over).toMatchObject({ ok: false, status: 429, code: 'quota_exceeded' });
      expect(over.headers?.['x-quota-remaining']).toBe(0);
      expect(over.headers?.['x-quota-reset']).toBe('2030-07-01');
    });

    it('does not charge the quota for calls the rate limit refused', async () => {
      const { plaintext, key } = await freshKey(2, 100);
      for (let i = 0; i < 5; i++) await consume(plaintext, '/v1/ping', at);
      const q = await db().query<{ hits: number }>('select hits from quota_months where key_id=$1', [key.id]);
      expect(q.rows[0].hits).toBe(2);
    });

    it('resets in a new month', async () => {
      const { plaintext } = await freshKey(1000, 1);
      expect((await consume(plaintext, '/v1/ping', new Date('2030-01-31T23:59:00Z'))).ok).toBe(true);
      expect((await consume(plaintext, '/v1/ping', new Date('2030-01-31T23:59:30Z'))).ok).toBe(false);
      expect((await consume(plaintext, '/v1/ping', new Date('2030-02-01T00:00:10Z'))).ok).toBe(true);
    });
  });

  describe('keys', () => {
    it('rejects unknown and revoked keys with 401', async () => {
      expect(await consume('kl_live_nope', '/v1/ping', at)).toMatchObject({ status: 401, code: 'invalid_key' });
      const { plaintext, key } = await freshKey(10, 10);
      await db().query('update api_keys set revoked_at = now() where id=$1', [key.id]);
      expect(await consume(plaintext, '/v1/ping', at)).toMatchObject({ status: 401, code: 'key_revoked' });
    });

    it('stores only the hash and a prefix, never the plaintext', async () => {
      const { plaintext, key } = await freshKey(10, 10);
      const row = (await db().query('select * from api_keys where id=$1', [key.id])).rows[0];
      expect(row.hash).toBe(sha(plaintext));
      expect(row.prefix).toBe(plaintext.slice(0, 16));
      expect(JSON.stringify(row)).not.toContain(plaintext);
    });
  });
});
