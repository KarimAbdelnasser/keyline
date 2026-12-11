import crypto from 'node:crypto';
import { db, rid } from '../src/db';
import { newKey } from '../src/keys';

export const hasDb = Boolean(process.env.TEST_DATABASE_URL);
export const describeDb = hasDb ? describe : describe.skip;

/** A fresh tenant with one key, so tests never share counters. */
export async function freshKey(rate: number, quota: number) {
  const tenantId = rid('ten');
  await db().query('insert into tenants (id,name,email,session_token) values ($1,$2,$3,$4)',
    [tenantId, 'Test', tenantId + '@test.demo', 'sess_' + crypto.randomBytes(8).toString('hex')]);
  return newKey(tenantId, 'test key', rate, quota);
}
