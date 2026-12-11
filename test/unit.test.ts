import { sslFor } from '../src/db';
import { bearer, clampInt } from '../src/http';
import { minuteWindow, monthKey, retryAfter } from '../src/limits';
import { transform } from '../src/transform';

describe('transform', () => {
  it.each([
    ['upper', 'Hello', 'HELLO'],
    ['lower', 'Hello', 'hello'],
    ['reverse', 'abc', 'cba'],
    ['slug', '  Rate Limits & Quotas! ', 'rate-limits-quotas'],
    ['words', ' one two  three ', '3'],
  ])('%s', (op, text, output) => {
    expect(transform(text, op)).toEqual({ op, input_length: text.length, output });
  });
  it('defaults to upper', () => {
    expect(transform('a', undefined)).toMatchObject({ op: 'upper', output: 'A' });
  });
  it('refuses empty, oversized and unknown input', () => {
    expect(transform('', 'upper')).toMatchObject({ error: 'invalid_request' });
    expect(transform(42, 'upper')).toMatchObject({ error: 'invalid_request' });
    expect(transform('x'.repeat(2001), 'upper')).toMatchObject({ error: 'too_large' });
    expect(transform('x', 'shout')).toMatchObject({ error: 'unknown_op' });
    expect(transform('x', 'toString')).toMatchObject({ error: 'unknown_op' });
  });
});

describe('windows', () => {
  it('starts the minute window on the minute', () => {
    expect(minuteWindow(new Date('2026-03-05T10:41:37.250Z')).toISOString()).toBe('2026-03-05T10:41:00.000Z');
  });
  it('keys the quota by UTC month', () => {
    expect(monthKey(new Date('2026-03-31T23:59:59Z')).toISOString()).toBe('2026-03-01T00:00:00.000Z');
  });
  it('tells the caller to retry when the window ends, never less than a second', () => {
    const w = new Date('2026-03-05T10:41:00Z');
    expect(retryAfter(w, new Date('2026-03-05T10:41:15Z'))).toBe(45);
    expect(retryAfter(w, new Date('2026-03-05T10:41:59.900Z'))).toBe(1);
  });
});

describe('helpers', () => {
  it('reads a bearer token', () => {
    expect(bearer('Bearer kl_live_abc')).toBe('kl_live_abc');
    expect(bearer('bearer   x ')).toBe('x');
    expect(bearer('Basic abc')).toBeNull();
    expect(bearer(undefined)).toBeNull();
  });
  it('clamps integers', () => {
    expect(clampInt('5', 1, 10, 3)).toBe(5);
    expect(clampInt('nope', 1, 10, 3)).toBe(3);
    expect(clampInt(99, 1, 10, 3)).toBe(10);
  });
  it('uses TLS remotely and skips it locally', () => {
    expect(sslFor('postgres://u:p@host.neon.tech/db')).toEqual({ rejectUnauthorized: false });
    expect(sslFor('postgres://u:p@127.0.0.1:5432/db')).toBe(false);
  });
});
