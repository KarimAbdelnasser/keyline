# Keyline

API keys with per-minute rate limits and monthly quotas, and the console that shows them working.

**Live demo:** https://keyline-quota.vercel.app/

## What it does

- Issues API keys for a tenant, each with its own limit and quota.
- Enforces a fixed one-minute window per key: over the limit is a 429 with `retry-after` set to the seconds left in that minute.
- Tracks monthly quota per key and refuses work past it.
- Logs every request so the console can chart usage per minute and per key.

## Stack

- TypeScript on Node.js 18+ and Postgres (`pg`), deployed as one Vercel function (`api/index.ts`, code in `src/`).
- Vanilla JavaScript console in `public/`, no framework and no build step.
- Jest with ts-jest for tests, GitHub Actions for CI.

## Run it locally

```bash
git clone <this repo>
cd keyline
npm install
export DATABASE_URL=postgres://user:pass@host/db
npm run dev            # http://localhost:3000
```

The API creates its tables on first request and seeds a demo tenant and key.

## API

```
POST /api/admin/signup                    create a tenant and its first key
POST /api/admin/demo                      open the seeded demo workspace
GET  /api/admin/me                        tenant, keys with limits and usage
POST /api/admin/keys                      create a key { name, rate_limit, monthly_quota }
POST /api/admin/keys/:id/revoke           revoke a key
POST /api/admin/keys/:id/rotate           revoke a key and issue its replacement
PATCH /api/admin/keys/:id/limits          change a key's limits
POST /api/admin/keys/:id/burst            fire a burst of calls to show the limit
GET  /api/admin/series?key=               per-minute series for the charts
GET  /api/admin/log                       recent requests
POST /api/admin/reset                     reset the demo
GET  /api/v1/ping                         a metered call
POST /api/v1/transform                    a metered call that does work { text, op }
GET  /api/v1/usage                        usage for the calling key
```

Metered routes take `Authorization: Bearer <key>`; admin routes take the console session the same way.

```bash
curl -s -H "Authorization: Bearer $KEY" localhost:3000/api/v1/ping
# 200 with the key's remaining allowance in the headers

curl -s -X POST -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"text":"Rate limits and quotas","op":"slug"}' localhost:3000/api/v1/transform
# {"op":"slug","input_length":22,"output":"rate-limits-and-quotas"}
```

`op` is one of `upper`, `lower`, `reverse`, `slug` or `words`; text is capped at 2000 characters.

## Architecture

Keys, windows and quotas are rows in Postgres. Each metered call increments the current minute's counter for the key in a single atomic upsert (`insert ... on conflict do update ... returning hits`), so parallel calls cannot both read the same count, checks it against the key's limit, and either serves the request or returns 429. Monthly quota is a separate counter keyed by year and month. The console reads the same tables through the admin routes, which is why the charts and the enforcement can never disagree.

## Tests and verification

```bash
npm run typecheck
TEST_DATABASE_URL=postgres://postgres@localhost:5432/keyline_test npm test
```

- Unit tests cover the transform ops, window and quota keys, and `retry-after`.
- Database tests run against a real Postgres: exactly `rate_limit` calls pass in a minute, then 429; 30 parallel calls on a limit of 10 let exactly 10 through; the next minute starts afresh; the monthly quota refuses past its limit and resets in a new month; calls refused by the rate limit do not use quota; revoked and unknown keys get 401; only the key's hash is stored.
- HTTP tests drive the handler end to end: signup, duplicate signup (409), headers, transform, rotation and burst.

Without `TEST_DATABASE_URL` the database tests are skipped, so `npm test` never touches the database in `DATABASE_URL`. CI runs everything against a Postgres 16 service.

## Notes

- The demo account and its key are seeded, so the console works on a fresh database.
