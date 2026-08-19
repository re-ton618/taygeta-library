# Deadlock Buddy Share Service

Native Bun service for storing and retrieving validated Deadlock Buddy version 3 custom-tab bundles. Documents are **not encrypted**. Anyone possessing a valid opaque ID can retrieve its profile.

## Architecture

`Bun.serve` exposes five routes. Zod strictly validates input, canonical JSON recursively sorts object keys, SHA-256 identifies the complete normalized document, and Base58 encodes an initial 16-byte hash prefix. Redis stores canonical JSON as binary gzip plus its full hash and metadata. A Lua compare-and-insert transaction extends the prefix through 32 bytes on collision and never overwrites another hash. Successful retrievals increment a Redis sorted set of view counts. The readable slug is decorative; only the ID is accepted for retrieval.

## Local setup

Requires Bun 1.2+ and Redis.

```sh
bun install --frozen-lockfile
cp .env.example .env
bun run dev
```

Useful commands:

```sh
bun run typecheck
bun run lint
bun test
bun test --watch
bun run build
bun run start
```

`start` runs `dist/index.js`; run `bun run build` first.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `REDIS_URL` | required | Redis connection URL; never log it |
| `PORT` / `HOST` | `3000` / `0.0.0.0` | Listener |
| `KEY_PREFIX` | `deadlock-share:v1` | Redis key namespace |
| `FRONTEND_ORIGINS` | `http://localhost:5173` | Exact comma-separated CORS origins; `*` is allowed alone and never enables credentials |
| `MAX_BODY_BYTES` | `300000` | Maximum consumed HTTP body |
| `MAX_PROFILE_BYTES` | `262144` | Canonical and bounded decompressed limit |
| `MAX_COMPRESSED_BYTES` | `262144` | Stored gzip limit |
| `RATE_LIMIT_CREATE_MAX` | `30` | Creates per instance/window/IP |
| `RATE_LIMIT_READ_MAX` | `240` | Reads per instance/window/IP |
| `RATE_LIMIT_WINDOW_MS` | `60000` | Rate window |
| `PROFILE_TTL_SECONDS` | empty | Optional positive TTL; empty persists indefinitely |
| `REFRESH_TTL_ON_READ` | `false` | Refresh all three record keys; requires TTL |
| `REDIS_READY_TIMEOUT_MS` | `1000` | Readiness timeout |
| `POPULAR_DEFAULT_LIMIT` | `20` | Default `GET /v1/shares/popular` page size |
| `POPULAR_MAX_LIMIT` | `50` | Maximum accepted `limit` query value |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, or `error` |
| `TRUST_PROXY` | `false` | Trust only the first `X-Forwarded-For` value for rate identity |

TTL trades durability for automatic expiry. The default limiter is per application instance; use one Railway replica for exact limits or replace it with a distributed Redis limiter before horizontally scaling.

## API

All responses are JSON except successful preflight. Errors have `error` and `message`; validation failures may add safe `details`.

### Create

```sh
curl -X POST http://localhost:3000/v1/shares \
  -H 'Content-Type: application/json' \
  -d '{"name":"Hero Stats","profile":{"version":3,"pages":[{"title":"NA Picks","widgets":[{"id":"chart-1","type":"hero-winrate-over-time","x":0,"y":0,"w":2,"h":19,"settings":{"heroIds":[1,3,4],"minUnixTimestamp":1768780800,"minAverageBadge":61,"maxAverageBadge":116}}]}]}}'
```

HTTP 200 for both insertion and deduplication:

```json
{"id":"QmP2f8f6xAQwNcX38S8VvZ","name":"Hero Stats","slug":"hero-stats","path":"/s/hero-stats-QmP2f8f6xAQwNcX38S8VvZ","created":true,"bytes":{"raw":108,"compressed":95}}
```

The normalized display name participates in identity. Equivalent Unicode whitespace deduplicates; different normalized names do not.

Version 3 accepts three strict widget variants. Geometry-only widgets contain `id`, `type`, `x`, `y`, `w`, and `h`; valid types are `telemetry-snapshot`, `rank-distribution`, `na-leaderboard`, `hero-popularity`, `hero-winrate`, `item-popularity`, `item-winrate`, and `popular-layouts`. `hero-winrate-over-time` additionally requires a strict `settings` object with 1–8 unique catalog `heroIds`. `total-matches-over-time` requires a strict `settings` object with 1–8 unique game-stat `metrics`. Both time-series widgets require a positive safe-integer `minUnixTimestamp` and integer `minAverageBadge`/`maxAverageBadge` values from 0 through 116 where the minimum does not exceed the maximum. Valid game-stat metrics are the response fields supported by the frontend game-stats chart, excluding `bucket`; unknown metrics are rejected. Geometry-only widgets reject `settings`; version 2 documents are rejected.

### Retrieve

```sh
curl http://localhost:3000/v1/shares/QmP2f8f6xAQwNcX38S8VvZ
```

HTTP 200 includes `id`, canonical `name`, decorative `slug` and frontend `path`, `profile`, byte counts, `createdAt`, and `views`. Each successful retrieval increments `views`. The API does not parse `/s/<slug>-<id>`; the frontend must extract the opaque ID.

### Popular

```sh
curl 'http://localhost:3000/v1/shares/popular?limit=20'
```

HTTP 200 lists shares that have been retrieved at least once, highest `views` first:

```json
{"shares":[{"id":"QmP2f8f6xAQwNcX38S8VvZ","name":"Hero Stats","slug":"hero-stats","path":"/s/hero-stats-QmP2f8f6xAQwNcX38S8VvZ","views":12,"createdAt":"2026-08-16T12:00:00.000Z","bytes":{"raw":108,"compressed":95}}]}
```

`limit` is optional, defaults to `POPULAR_DEFAULT_LIMIT`, and must be an integer from 1 through `POPULAR_MAX_LIMIT`. The list omits profile payloads. Ranking is not unique per visitor.

Common errors:

```json
{"error":"INVALID_ID","message":"Share ID is invalid"}
{"error":"NOT_FOUND","message":"Share not found"}
{"error":"RATE_LIMITED","message":"Rate limit exceeded"}
```

Other stable codes are `INVALID_REQUEST`, `PAYLOAD_TOO_LARGE`, `UNSUPPORTED_MEDIA_TYPE`, `INTERNAL_ERROR`, and `SERVICE_UNAVAILABLE`.

### Operations

```sh
curl http://localhost:3000/health
curl http://localhost:3000/ready
```

`/health` proves process liveness without Redis. `/ready` performs a bounded Redis ping and returns 503 when unavailable.

## Redis data model

For ID `<id>`:

```text
deadlock-share:v1:profile:<id>  binary gzip canonical document
deadlock-share:v1:hash:<id>     lowercase full SHA-256
deadlock-share:v1:meta:<id>     compact JSON metadata
deadlock-share:v1:views         sorted set of share IDs scored by retrieval count
```

Profile, hash, and metadata keys are written atomically and receive the same optional TTL. The views set is updated on successful retrieval and has no TTL; missing or expired members are removed when a retrieve misses or when popular ranking skips them. Partial records, invalid gzip, hash mismatches, noncanonical bytes, and invalid stored documents return a controlled 500 and emit privacy-safe diagnostics.

## Docker

```sh
docker build -t deadlock-share .
docker run --rm -p 3000:3000 -e REDIS_URL=redis://host.docker.internal:6379 deadlock-share
```

The pinned multi-stage image builds with Bun and runs as the non-root `bun` user.

## Railway

1. Deploy this repository with the Dockerfile.
2. Attach persistent Railway Redis and set `REDIS_URL` using a Railway variable reference, not a copied public credential.
3. Set `FRONTEND_ORIGINS=https://your-frontend.example` exactly.
4. Railway supplies `PORT`; leave `HOST=0.0.0.0`.
5. Set the health-check path to `/health`; use `/ready` for Redis diagnostics.
6. Keep `TRUST_PROXY=false` unless rate-limit identity must use Railway's forwarded client address. If enabled, the service trusts only the first forwarded value; ensure the service is reachable only through the trusted platform proxy.
7. Deploy one service replica unless accepting per-instance rate-limit multiplication.

No Redis data belongs in the application image. Rotate any credential shared outside Railway and update the `REDIS_URL` reference before production use.
