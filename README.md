# Keyline

API keys with per-minute rate limits and monthly quotas, and the console that shows them working.

**Live demo:** https://keyline-quota.vercel.app/

## What it does

- Issues API keys for a tenant, each with its own limit and quota.
- Enforces a per-minute sliding window: over the limit is a 429 with `retry-after`.
- Tracks monthly quota per key and refuses work past it.
- Logs every request so the console can chart usage per minute and per key.

## Stack

- Node.js 18+ and Postgres (`pg`), deployed as a Vercel function in `api/index.js`.
- Vanilla JavaScript console in `public/`, no framework and no build step.

## Run it locally

```bash
git clone <this repo>
cd keyline
npm install
export DATABASE_URL=postgres://user:pass@host/db
node dev.js            # http://localhost:3000
```

The API creates its tables on first request and seeds a demo tenant and key.

## API

```
POST /api/admin/signup                    create a tenant and its first key
GET  /api/admin/me                        tenant, keys and plan
GET  /api/admin/keys                      keys with limits and usage
GET  /api/admin/series?key=               per-minute series for the charts
GET  /api/admin/log                       recent requests
POST /api/admin/reset                     reset the demo
GET  /api/v1/ping                         a metered call
GET  /api/v1/transform?text=              a metered call that does work
GET  /api/v1/usage                        usage for the calling key
```

Metered routes take `Authorization: Bearer <key>`.

```bash
curl -s -H "Authorization: Bearer $KEY" localhost:3000/api/v1/ping
# 200 with the key's remaining allowance in the headers
```

## Architecture

Keys, windows and quotas are rows in Postgres. Each metered call opens a transaction, increments the current minute's counter for the key, checks it against the key's limit, and either serves the request or returns 429. Monthly quota is a separate counter keyed by year and month. The console reads the same tables through the admin routes, which is why the charts and the enforcement can never disagree.

## Tests and verification

No automated suite in this repo yet. Verified through the console and the metered routes: a burst past the limit returns 429 with `retry-after`, the series chart shows the exact minute it happened, and the quota counter matches the log.

## Notes

- The demo account and its key are seeded, so the console works on a fresh database.
