import type { IncomingMessage, ServerResponse } from 'node:http';

export type Json = Record<string, unknown>;
export type Headers = Record<string, string | number | null | undefined>;

export function send(res: ServerResponse, status: number, body: unknown, headers?: Headers): void {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-headers', 'authorization,content-type,idempotency-key');
  res.setHeader('access-control-allow-methods', 'GET,POST,PATCH,DELETE,OPTIONS');
  if (headers) for (const [k, v] of Object.entries(headers)) if (v !== undefined && v !== null) res.setHeader(k, String(v));
  res.end(JSON.stringify(body, null, 2));
}

/** Parse a JSON body; anything unreadable becomes an empty object. */
export function readBody(req: IncomingMessage): Promise<Json> {
  return new Promise((resolve) => {
    let d = '';
    req.on('data', (c: Buffer) => { d += c; if (d.length > 1e6) req.destroy(); });
    req.on('end', () => {
      try {
        const v: unknown = d ? JSON.parse(d) : {};
        resolve(v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
      } catch { resolve({}); }
    });
  });
}

/** The token from `Authorization: Bearer <token>`, or null. */
export function bearer(authorization: string | undefined): string | null {
  const m = (authorization || '').match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

export function clampInt(v: unknown, min: number, max: number, dflt: number): number {
  const n = parseInt(String(v), 10);
  return Number.isNaN(n) ? dflt : Math.min(max, Math.max(min, n));
}
