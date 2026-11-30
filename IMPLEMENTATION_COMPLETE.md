# Credit Payments | implementation and operations guide

**Version:** 1.0 MVP reference implementation  
**Assignment:** Asynchronous User Credit Payment Backend (task-backend tops.pdf, pages 1–3)  
**Stack:** NestJS 10, TypeScript, PostgreSQL 16, Prisma 6, RabbitMQ 4.1, Redis 7.4, NGINX, Docker Compose.  
**Verification status:** Domain unit tests and syntax checks passed locally. Full build, Prisma validation, container startup, and integration tests are **not executed** in the authoring environment (npm DNS unavailable; Docker and backing services unavailable). CI is provided as the acceptance gate. Do not claim production certification until it passes.

## 1. Scope and acceptance mapping

| Assignment requirement | Implementation |
|---|---|
| Per-user credit balances and recharge | Admin account creation and idempotent credits; `users`, `transactions` |
| Asynchronous payment request API | `POST /v1/payments` returns HTTP 202 after a committed outbox entry |
| Atomic debit, insufficient balance, simulation | `Payments.process`, conditional UPDATE and transaction, opt-in deterministic simulation |
| Payment state management | PENDING, QUEUED, PROCESSING, SUCCEEDED, FAILED; cancellation intentionally omitted (optional) |
| Debit transaction history | Unique payment-to-ledger relation; positive integer amount and DEBIT/CREDIT type |
| Significant event history | CREATED, QUEUED, PROCESSING_STARTED, SUCCEEDED, FAILED, ATTEMPT_ERROR, RETRY_TRIGGERED |
| Retry technical errors only | Four attempts total, 1/2/4-second delay, durable scheduling; no retry on insufficient funds |
| Minimal admin panel | `/admin` browser UI, account listing, credit, detail, transactions, usage and period aggregation |
| Required technologies | NestJS, Prisma, PostgreSQL, RabbitMQ and Redis |

## 2. Architecture and design decisions

A modular monolith with two independently deployed processes is sufficient for the assignment. `api.ts` hosts HTTP controllers and application services; `worker.ts` runs both the outbox relay and competing consumer. Both use the same database schema. The domain layer is framework-independent and contains payment policy, validation of internal jobs, retry classification and deterministic failure simulation. Application services orchestrate transactions; infrastructure contains Prisma, Redis and broker connections. HTTP controllers handle authorization and validation, not payment mutation logic. This is pragmatic Clean Architecture: application services use Prisma's unit-of-work API directly rather than pretending that a generic repository can hide financial transaction semantics. To make the application layer completely framework/ORM independent in a larger project, extract transaction-aware ports and adapter implementations; do not introduce separate transactions for each repository call.

Patterns: Dependency Injection (Nest), Unit of Work (interactive Prisma transaction), Transactional Outbox, Competing Consumers, Idempotent Consumer, Strategy-like failure policy (pure function), append-only ledger and explicit state transitions. SRP is enforced by component boundaries. The design prioritizes understandable invariants over class proliferation.

```mermaid
flowchart TD
  C[Client / Admin UI] --> N[NGINX]
  N --> A[Stateless NestJS API replicas]
  A --> R[(Redis rate limit)]
  A --> P[(PostgreSQL)]
  P --> O[Worker outbox relay replicas]
  O --> Q[RabbitMQ quorum queue]
  Q --> W[Worker consumer replicas]
  W --> P
  Q --> D[Malformed job DLQ]
```

### 2.1 Financial invariants

- Amounts are positive integer minor units, one currency/credit unit for the entire MVP. No floating-point money. Request amounts are numbers within 1–1,000,000,000,000 (safe JS integer range); responses encode database BigInts as decimal strings. The balance has the same upper bound and never goes negative.
- The ledger and balance are changed within the same transaction. Each successful payment has exactly one DEBIT; each successful credit adds exactly one CREDIT; failed payments have no debit.
- `(user_id, idempotency_key)` uniquely identifies a submission. Same key and same canonical payload returns the existing record. Same key with different payload returns 409. Invoice reference is not assumed to be unique; a new idempotency key is a new payment. If the business requires one payment per invoice, add a separate uniqueness constraint after defining invoice scope.
- `(user_id, credit_key)` uniquely identifies a recharge. Credit authorization is admin-only. Both credit mutation and ledger insert are atomic.
- `transactions.payment_id` is unique. The worker locks the payment record before inspecting its current status and attempt. A stale/duplicate job is acknowledged with no mutation.
- Concurrent payments on different accounts can run in parallel. Concurrent payments on one account serialize at the balance row. `UPDATE ... WHERE balance >= amount` is the authoritative admission condition; at READ COMMITTED PostgreSQL re-evaluates the condition on the current row after waiting for another writer. No read-check-write race. A database CHECK is an additional safeguard, not a substitute for transaction semantics.
- No network calls within the financial debit transaction. The outbox relay does hold an outbox-row lock across a bounded broker confirmation (2.5 seconds) to simplify MVP delivery. Use batch/lease dispatch for very high throughput after benchmarking.

### 2.2 Database entities and relationships

`users 1:N payment_requests`, `users 1:N transactions`, `payment_requests 1:0..1 transactions`, `payment_requests 1:N payment_events`, `payment_requests 1:N outbox`. Each attempt has one outbox row. All timestamps are UTC `timestamptz`. Foreign keys, unique constraints, amount checks and attempt bounds are included in the initial SQL migration. Prisma schema describes relationships; SQL migration additionally enforces checks. `prisma/reconcile.sql` validates aggregate balances against ledger and finds orphaned/mismatched debit records. Ledger rows and payment events are append-only by application convention; separate database privileges and tamper-evident audit are production hardening, not implemented here.

### 2.3 Payment sequence and crash recovery

1. Authenticate the caller, check user ownership, validate fields and key.
2. Lock the account row briefly to serialize duplicate submission decisions; check existing idempotency key.
3. Insert PENDING payment, CREATED event, outbox row and QUEUED event; set QUEUED, commit. Return 202. This means durably accepted, not paid or necessarily published to RabbitMQ.
4. A relay selects a due unpublished row using `FOR UPDATE SKIP LOCKED`; sends a persistent, mandatory message to a durable quorum queue; waits for publisher confirm; marks published and commits. If the relay crashes after confirm before marking published, the next relay can publish again. This is intentional at-least-once delivery.
5. A consumer validates the job; locks the payment row; ignores terminal or stale generation; records PROCESSING and PROCESSING_STARTED in the transaction. It attempts conditional debit, then failure simulation, ledger insertion and terminal state/event.
6. If balance is insufficient, it commits FAILED with `INSUFFICIENT_FUNDS`, no ledger debit. If successful, it commits the debit, ledger and SUCCEEDED together. Only after durable processing does it ACK RabbitMQ.
7. On technical error, the financial transaction rolls back. A separate transaction locks the same payment, checks generation/status and persists the retry event and next outbox entry, or terminal failure. A recovered PROCESSING_STARTED event indicates an attempted execution that rolled back or was interrupted. ACK only after this bookkeeping commits. If bookkeeping fails (e.g. database is unavailable), the worker delays one second and NACKs for redelivery. A prolonged DB outage is not counted as a completed retry attempt until bookkeeping is durable.
8. Crash after commit before ACK: RabbitMQ redelivery sees terminal status or changed generation, so no additional debit. Crash before commit: database rolls back and the job is redelivered. Network ambiguity at commit is resolved by reading the persisted status/generation under lock.

PENDING and PROCESSING are represented in event history, not externally observable committed intermediate states. This design deliberately avoids stuck PROCESSING rows and unnecessary recovery leases. A polling client normally sees QUEUED then a terminal state. If the evaluator explicitly requires live PROCESSING visibility, implement a committed claim with a fencing token, expiry and recovery loop; do not simply commit PROCESSING before work without recovery.

### 2.4 Retry policy

| Attempt | Delay before attempt | Behavior |
|---|---:|---|
| 1 | 0 s | Initial execution |
| 2 | 1 s | First retry |
| 3 | 2 s | Second retry |
| 4 | 4 s | Final retry |

Known transient Prisma errors, PostgreSQL serialization/deadlock/connection errors, and simulated technical errors qualify. Unexpected errors are failed with `UNEXPECTED_ERROR` and should be investigated. Repeated technical errors end as `TECHNICAL_RETRIES_EXHAUSTED`. Insufficient funds is terminal and does not retry automatically even after top-up; submit a new payment with a new key after balance changes. This resolves the assignment's optional exception conservatively. Broker publish failure is a transport problem, not an execution attempt; the durable outbox retries publication after reconnect. Malformed broker payloads are rejected to a DLQ. Valid but stale jobs are acknowledged. There is no claim of exactly-once message delivery; the financial effect is idempotent under the documented database constraints and failure model.

Simulation is disabled by default; `SIMULATE_FAILURES=true` enables it. A reference containing FAIL (case-insensitive) always raises a simulated technical error if funds are sufficient. Otherwise probability increases linearly from zero at 1,000 units to a maximum 65%, using a deterministic hash of payment ID and attempt. Simulation runs after tentative debit so the test exercises rollback. Do not enable simulation in production.

## 3. Repository layout

See the source appendix in the accompanying `IMPLEMENTATION_COMPLETE.md` for every file. The ZIP is the runnable source repository; do not copy code by hand from the appendix unless necessary.

## 4. Setup and deployment, step by step

Prerequisites: Docker Engine/Desktop with Compose v2, internet access to image and npm registries, Git (optional). Node 22 is included in the container. Run from repository root.

```bash
# 1. Generate local credentials (hex is URL-safe).
python3 - <<'PY'
import secrets
with open('.env','w') as f:
    for key in ['POSTGRES_PASSWORD','RABBITMQ_PASSWORD','REDIS_PASSWORD','ADMIN_TOKEN']:
        f.write(f'{key}={secrets.token_hex(32)}\n')
    f.write('SIMULATE_FAILURES=false\n')
PY
# 2. Validate Compose and build/start the services.
docker compose config --quiet
docker compose up -d --build postgres rabbitmq redis migrate api worker gateway
# 3. Inspect health and logs; the migrate container should exit successfully.
docker compose ps -a
docker compose logs migrate worker api --tail=100
curl -fsS http://localhost:3000/health/ready
# 4. Open http://localhost:3000/admin and paste ADMIN_TOKEN from .env.
```

The local ingress binds only to 127.0.0.1. No database, Redis or RabbitMQ ports are published. Use hexadecimal or URL-encoded credentials in connection URLs. The migration service executes `prisma migrate deploy` before app replicas start. Keep migration execution separate in production. Restart the application using `docker compose restart api worker`; do not delete data volumes. `docker compose down -v` is destructive, for disposable test environments only.

### 4.1 API contract

All `/v1` routes require a Bearer token. Admin token is configured by environment; account creation returns a random user token once. User tokens are stored as SHA-256 digests, not plaintext. Admin may operate across accounts; user tokens can submit/read own payments and read own balance. IDs are UUIDs. Response values for money are strings. Validation rejects unknown fields, decimal/negative amounts, invalid UUIDs and malformed keys. Idempotency keys are 8–128 URL-safe characters. API uses 202 for accepted/replayed payment submissions and 200 for credit/replayed credit requests.

| Method | Route | Role | Purpose |
|---|---|---|---|
| GET | `/health/live` | public | Process liveness |
| GET | `/health/ready` | public | DB and Redis readiness (broker intentionally excluded) |
| GET | `/admin` | public shell | Admin UI, data requests require admin token |
| POST | `/v1/admin/users` | admin | Create user, return token once |
| POST | `/v1/admin/users/:id/credits` | admin | Recharge (idempotency header required) |
| GET | `/v1/admin/users` | admin | Paginated list (`skip`, `take`) |
| GET | `/v1/admin/users/:id` | admin | Account details |
| GET | `/v1/admin/users/:id/transactions` | admin | Paginated ledger |
| GET | `/v1/admin/users/:id/usage` | admin | Lifetime credits, debits and debit count |
| GET | `/v1/admin/reports` | admin | Daily/monthly/yearly totals, UTC range `[from,to)` |
| POST | `/v1/payments` | own/admin | Submit payment (idempotency header required) |
| GET | `/v1/payments/:id` | own/admin | Status, events and transaction |
| GET | `/v1/users/:id/balance` | own/admin | Current balance |

Report totals represent committed ledger operations and omit empty time buckets. Pagination defaults to 50, maximum 100; offset pagination is sufficient for this MVP but use keyset pagination for large histories. Error codes: 400 invalid input, 401 bad/missing credentials, 403 forbidden, 404 missing/not-owned payment, 409 conflicting replay or balance cap, 429 rate limited, 503 dependency unavailable, 500 unexpected server error.

### 4.2 Exercise the full flow (curl + jq)

```bash
set -a; . ./.env; set +a
BASE=http://localhost:3000
USER=$(curl -fsS "$BASE/v1/admin/users" -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'Content-Type: application/json' -d '{"name":"Demo account"}')
USER_ID=$(echo "$USER" | jq -r .id)
USER_TOKEN=$(echo "$USER" | jq -r .token)
CREDIT_KEY=$(python3 -c 'import uuid; print(uuid.uuid4())')
curl -fsS "$BASE/v1/admin/users/$USER_ID/credits" -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Idempotency-Key: $CREDIT_KEY" -H 'Content-Type: application/json' \
  -d '{"amount":1000,"reference":"initial-credit"}'
PAYMENT_KEY=$(python3 -c 'import uuid; print(uuid.uuid4())')
BODY=$(jq -nc --arg userId "$USER_ID" '{userId:$userId,amount:250,reference:"INV-1",description:"Demo payment"}')
PAYMENT=$(curl -fsS "$BASE/v1/payments" -H "Authorization: Bearer $USER_TOKEN" \
  -H "Idempotency-Key: $PAYMENT_KEY" -H 'Content-Type: application/json' -d "$BODY")
PAYMENT_ID=$(echo "$PAYMENT" | jq -r .id)
curl -fsS "$BASE/v1/payments/$PAYMENT_ID" -H "Authorization: Bearer $USER_TOKEN"
# Poll until SUCCEEDED; then balance should be "750" with simulation disabled.
curl -fsS "$BASE/v1/users/$USER_ID/balance" -H "Authorization: Bearer $USER_TOKEN"
# Repeat identical submission with the same key: same payment ID, no second debit.
curl -fsS "$BASE/v1/payments" -H "Authorization: Bearer $USER_TOKEN" \
  -H "Idempotency-Key: $PAYMENT_KEY" -H 'Content-Type: application/json' -d "$BODY"
```

## 5. Automated tests and verification

Use a disposable environment. Run the full suite with simulation enabled to exercise forced failures. All credentials from `.env` remain local; CI uses disposable credentials.

```bash
SIMULATE_FAILURES=true docker compose up -d --build --scale api=2 --scale worker=3 postgres rabbitmq redis migrate api worker gateway
SIMULATE_FAILURES=true docker compose --profile test run --rm test
# Broker/outbox recovery: submit when workers are offline, then restart.
docker compose stop worker
docker compose --profile test run --rm --no-deps test node test/recovery.cjs submit
docker compose start worker
docker compose --profile test run --rm --no-deps test node test/recovery.cjs verify
# Reconcile on the database; all 3 SELECT queries must return zero rows.
docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U credit -d credit < prisma/reconcile.sql
```

The CI workflow runs the scaled integration suite and durable outbox recovery. It is intentionally not marked as passed until it runs. The unit suite covers domain policies and classification. Integration assertions include concurrent duplicate payment and credit submissions, key mismatch, ownership, authorization, invalid amounts, insufficient funds, ledger reconciliation, broker duplicate redelivery, reporting, forced technical rollback, retry exhaustion and worker downtime recovery. Additional production qualification (not included as automated tests): SIGKILL exactly between commit/ACK or confirm/outbox mark, DB failover, broker-node failover, load/soak testing, backup restore, penetration testing. No throughput benchmark was run; do not advertise TPS or a numerical uptime SLA from this package.

Local verification performed: 14 TypeScript source files transpiled with global TypeScript without semantic dependency type checking; 6/6 domain tests passed using Node 22; JS syntax checks passed; YAML parsed. `npm view` returned EAI_AGAIN and services/Docker were absent. Package versions are explicitly specified but a generated `package-lock.json` is not included because dependencies could not be resolved. On a networked machine run `npm install --package-lock-only`, commit the lockfile, then run `npm ci`, `npx prisma validate` (with a valid DATABASE_URL), `npm run build`, and `npm audit` before deployment. Dockerfile uses `npm ci` if lockfile exists, otherwise `npm install` to bootstrap. The source is not represented as fully type-checked or end-to-end certified.

## 6. High availability and horizontal scaling

```bash
docker compose up -d --scale api=3 --scale worker=5 api worker gateway
```

NGINX uses Docker DNS for dynamically resolved API replicas. No container names or published ports constrain scaling. Each worker uses a prefetch of 16 and each process uses a Prisma pool of 10. PostgreSQL may have only ~100 available connections by default: 3 API + 5 workers can consume up to 80, before migration/admin/reserved connections. Budget pools across replicas, use a properly configured PgBouncer or managed pool, and benchmark concurrency. Hot accounts necessarily serialize; adding workers cannot make concurrent mutation of one balance lock-free. Adjust prefetch/pool after measuring. The outbox uses a poll loop with 150 ms idle delay and one confirmed job per transaction; start with this and measure before optimizing.

**MVP is horizontally scalable but not infrastructure-HA on one machine.** Single PostgreSQL, RabbitMQ, Redis and NGINX remain failure domains. Compose restarts containers, and durable PG/RabbitMQ volumes survive ordinary container restarts, not host/disk destruction. For production: managed PostgreSQL primary + synchronous standby/failover and PITR; three RabbitMQ nodes in different failure domains with quorum queues; Redis replication/failover or managed Redis, accepting rate-limit resets; multiple ingress nodes or managed load balancer; TLS; separate app/migration DB roles and broker permissions; image digests, lockfile, scanning and secrets manager; backups with tested restore. RabbitMQ quorum on one broker is durable but not redundant. API can accept requests while RabbitMQ is down, because acceptance only requires durable DB writes and Redis auth/rate limits. Redis outages intentionally fail closed for protected endpoints. Production dashboards should track outbox age/backlog, queue depth, redeliveries, consumer availability, DLQ depth, payment latency, failures/retry rates, DB lock waits/pool saturation, API p95/p99 and reconcile violations. Logging currently uses Nest's operational logs, not a full telemetry stack. Add OpenTelemetry/Prometheus, alerting and worker readiness/watchdog before claiming an SLA.

## 7. Security, operations and tradeoffs

- Use TLS at production ingress; never expose plaintext bearer tokens over public networks. The static admin HTML shell is public but every data endpoint is guarded. Browser credentials remain in page memory, not localStorage. UI uses textContent, not innerHTML, for untrusted data; Helmet sets protective headers. Redis Lua provides atomic shared fixed-window rate limiting (600/min user, 1,000/min admin); NGINX limits IP ingress to 100/s with burst 200. Adjust for proxies and use trusted IP configuration where applicable.
- Random 256-bit user tokens and admin token are suitable for the MVP. Production should use OIDC/JWT, short-lived credentials, rotation/revocation, admin RBAC, MFA and audited privileged actions. The MVP lacks token rotation/revocation API and per-admin identity; do not expose it directly on the Internet without hardening. Never log tokens or real secrets.
- Parameterized raw SQL only; no interpolated SQL identifiers. DTO whitelist rejects unexpected fields. Body cap 32 KiB. No CORS enabled, admin UI is same-origin. Redis is not a financial lock or cache. There is no card/PAN handling or external payment gateway, so this is an internal credit system, not a certified payment processor.
- Retain idempotency keys for the life of payment records. Retain unpublished outbox rows indefinitely until delivered; archive old published rows only under an explicit retention/recovery policy. Use migrations, backups, role grants and an audited process for corrections; never modify balances manually outside a corresponding ledger entry. For corruption or data-loss recovery, reconcile before resuming writes.
- `PENDING` and `PROCESSING` visibility, single currency, terminal business failures, API-key auth, offset pagination, and optional cancellation omitted are deliberate MVP decisions. Administrative panel is intentionally a small vanilla-JS dashboard, not a separate frontend build. No claim that all races, bugs or infrastructure failure modes can be eliminated; correctness is scoped to financial invariants and normal ACID/broker failure assumptions.

## 8. Four-to-five-day delivery schedule

Day 1: schema, migration, authentication, user credit API, payment submission and validation. Day 2: outbox, RabbitMQ confirmation/consumer, atomic debit and retry policy. Day 3: admin reports, event history, panel and Compose. Day 4: run CI, resolve build/integration failures, concurrency and recovery verification. Day 5: fault injection, documentation, security review, performance baseline and final submission. This is a recommended execution plan, not a claim that the unexecuted verification steps are complete.


## 9. Complete repository tree

```text
credit-payments/
  .dockerignore
  .env.example
  .github/workflows/ci.yml
  .gitignore
  Dockerfile
  README.md
  VERIFICATION.txt
  compose.yaml
  nginx.conf
  package.json
  prisma/migrations/20261130000000_init/migration.sql
  prisma/migrations/migration_lock.toml
  prisma/reconcile.sql
  prisma/schema.prisma
  public/admin.html
  public/admin.js
  src/api.ts
  src/application/accounts.ts
  src/application/payments.ts
  src/application/reports.ts
  src/domain/payment.ts
  src/http/auth.ts
  src/http/controllers.ts
  src/http/dto.ts
  src/infrastructure/config.ts
  src/infrastructure/database.ts
  src/infrastructure/redis.ts
  src/worker/broker.ts
  src/worker/runner.ts
  src/worker.ts
  test/domain.test.cjs
  test/e2e.test.cjs
  test/recovery.cjs
  tsconfig.json
```

## 10. Complete source appendix
Each block below corresponds to its exact repository path. The README above is the root README.md.

### `.dockerignore`
```text
node_modules/
dist/
.env
*.log
```

### `.env.example`
```text
POSTGRES_PASSWORD=local-postgres-password
RABBITMQ_PASSWORD=local-rabbit-password
REDIS_PASSWORD=local-redis-password
ADMIN_TOKEN=replace-with-at-least-32-random-characters
SIMULATE_FAILURES=false
```

### `.github/workflows/ci.yml`
```yaml
name: Integration verification
on: [push, pull_request]
jobs:
  integration:
    runs-on: ubuntu-latest
    timeout-minutes: 20
    env:
      POSTGRES_PASSWORD: ci-postgres-password
      RABBITMQ_PASSWORD: ci-rabbit-password
      REDIS_PASSWORD: ci-redis-password
      ADMIN_TOKEN: ci-only-admin-token-0123456789-abcdefgh
      SIMULATE_FAILURES: 'true'
    steps:
      - uses: actions/checkout@v4
      - run: docker compose config --quiet
      - run: docker compose up -d --build --scale api=2 --scale worker=3 postgres rabbitmq redis migrate api worker gateway
      - run: docker compose --profile test run --rm test
      - name: Durable outbox recovery
        run: |
          docker compose stop worker
          docker compose --profile test run --rm --no-deps test node test/recovery.cjs submit
          docker compose start worker
          docker compose --profile test run --rm --no-deps test node test/recovery.cjs verify
      - if: always()
        run: docker compose logs --no-color --tail=100
      - if: always()
        run: docker compose down -v
```

### `.gitignore`
```text
node_modules/
dist/
.env
*.log
```

### `Dockerfile`
```text
FROM node:22-bookworm-slim AS build
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
COPY package*.json ./
RUN if [ -f package-lock.json ]; then npm ci; else npm install --no-audit --no-fund; fi
COPY prisma ./prisma
COPY tsconfig.json ./
COPY src ./src
RUN npm run build
FROM node:22-bookworm-slim AS runtime
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./
COPY --chown=node:node prisma ./prisma
COPY --chown=node:node public ./public
COPY --chown=node:node test ./test
USER node
EXPOSE 3000
CMD ["node","dist/api.js"]
```

### `VERIFICATION.txt`
```text
Transpiled 14 TypeScript files (syntax/transpile only, not type checking)
TAP version 13
# Subtest: validates job generation and UUID
ok 1 - validates job generation and UUID
  ---
  duration_ms: 1.870025
  type: 'test'
  ...
# Subtest: bounded exponential retry delays
ok 2 - bounded exponential retry delays
  ---
  duration_ms: 0.92372
  type: 'test'
  ...
# Subtest: simulation is opt-in and forced failure is deterministic
ok 3 - simulation is opt-in and forced failure is deterministic
  ---
  duration_ms: 0.587464
  type: 'test'
  ...
# Subtest: larger amount produces nondecreasing probability over the same sample population
ok 4 - larger amount produces nondecreasing probability over the same sample population
  ---
  duration_ms: 6.628843
  type: 'test'
  ...
# Subtest: only known technical errors are retryable
ok 5 - only known technical errors are retryable
  ---
  duration_ms: 0.195434
  type: 'test'
  ...
# Subtest: terminal status and hash invariants
ok 6 - terminal status and hash invariants
  ---
  duration_ms: 0.131779
  type: 'test'
  ...
1..6
# tests 6
# suites 0
# pass 6
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 71.909221
All 3 JavaScript syntax checks passed
```

### `compose.yaml`
```yaml
x-app: &app
  build: .
  image: credit-payments:local
  init: true
  restart: unless-stopped
  environment: &env
    DATABASE_URL: postgresql://credit:${POSTGRES_PASSWORD:?set POSTGRES_PASSWORD}@postgres:5432/credit?connection_limit=10&pool_timeout=5
    AMQP_URL: amqp://credit:${RABBITMQ_PASSWORD:?set RABBITMQ_PASSWORD}@rabbitmq:5672?heartbeat=15
    REDIS_URL: redis://:${REDIS_PASSWORD:?set REDIS_PASSWORD}@redis:6379/0
    ADMIN_TOKEN: ${ADMIN_TOKEN:?set ADMIN_TOKEN}
    SIMULATE_FAILURES: ${SIMULATE_FAILURES:-false}
  stop_grace_period: 35s
services:
  postgres:
    image: postgres:16-alpine
    restart: unless-stopped
    environment:
      POSTGRES_USER: credit
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD}
      POSTGRES_DB: credit
    volumes: [pgdata:/var/lib/postgresql/data]
    healthcheck:
      test: [CMD-SHELL, 'pg_isready -U credit -d credit']
      interval: 3s
      timeout: 3s
      retries: 20
  rabbitmq:
    image: rabbitmq:4.1-management-alpine
    hostname: rabbitmq
    restart: unless-stopped
    environment:
      RABBITMQ_DEFAULT_USER: credit
      RABBITMQ_DEFAULT_PASS: ${RABBITMQ_PASSWORD}
    volumes: [rabbitdata:/var/lib/rabbitmq]
    healthcheck:
      test: [CMD, rabbitmq-diagnostics, -q, ping]
      interval: 5s
      timeout: 5s
      retries: 20
  redis:
    image: redis:7.4-alpine
    restart: unless-stopped
    environment:
      REDIS_PASSWORD: ${REDIS_PASSWORD}
    command: [sh, -c, 'exec redis-server --requirepass "$$REDIS_PASSWORD" --maxmemory 128mb --maxmemory-policy noeviction']
    healthcheck:
      test: [CMD-SHELL, 'REDISCLI_AUTH="$$REDIS_PASSWORD" redis-cli ping | grep PONG']
      interval: 3s
      timeout: 3s
      retries: 20
  migrate:
    <<: *app
    restart: 'no'
    command: [npm, run, migrate]
    depends_on:
      postgres: {condition: service_healthy}
  api:
    <<: *app
    command: [node, dist/api.js]
    depends_on:
      migrate: {condition: service_completed_successfully}
      redis: {condition: service_healthy}
    healthcheck:
      test: [CMD, node, -e, "fetch('http://localhost:3000/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
      interval: 5s
      timeout: 3s
      retries: 20
  worker:
    <<: *app
    command: [node, dist/worker.js]
    depends_on:
      migrate: {condition: service_completed_successfully}
      rabbitmq: {condition: service_healthy}
  gateway:
    image: nginx:1.28-alpine
    restart: unless-stopped
    ports: ['127.0.0.1:3000:8080']
    volumes: ['./nginx.conf:/etc/nginx/conf.d/default.conf:ro']
    depends_on:
      api: {condition: service_healthy}
  test:
    <<: *app
    profiles: [test]
    restart: 'no'
    environment:
      <<: *env
      API_URL: http://gateway:8080
    command: [sh, -c, 'npm test && npm run test:e2e']
    depends_on:
      gateway: {condition: service_started}
      worker: {condition: service_started}
volumes:
  pgdata:
  rabbitdata:
```

### `nginx.conf`
```nginx
resolver 127.0.0.11 valid=5s ipv6=off;
limit_req_zone $binary_remote_addr zone=ingress:10m rate=100r/s;
upstream credit_api { zone credit_api 64k; server api:3000 resolve; }
server {
  listen 8080;
  client_max_body_size 32k;
  limit_req_status 429;
  location / {
    limit_req zone=ingress burst=200 nodelay;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_connect_timeout 3s;
    proxy_read_timeout 20s;
    proxy_pass http://credit_api;
  }
}
```

### `package.json`
```json
{
  "name": "credit-payments", "version": "1.0.0", "private": true,
  "scripts": {"build":"prisma generate && tsc -p tsconfig.json", "start:api":"node dist/api.js", "start:worker":"node dist/worker.js", "migrate":"prisma migrate deploy", "test":"node --test test/domain.test.cjs", "test:e2e":"node --test test/e2e.test.cjs"},
  "dependencies": {"@nestjs/common":"10.4.15","@nestjs/core":"10.4.15","@nestjs/platform-express":"10.4.15","@prisma/client":"6.8.2","amqplib":"0.10.8","class-transformer":"0.5.1","class-validator":"0.14.2","helmet":"8.1.0","ioredis":"5.4.2","reflect-metadata":"0.2.2","rxjs":"7.8.2"},
  "devDependencies":{"@types/amqplib":"0.10.7","@types/express":"4.17.21","@types/node":"22.15.3","prisma":"6.8.2","typescript":"5.7.3"}
}
```

### `prisma/migrations/20261130000000_init/migration.sql`
```sql
CREATE TYPE "PaymentStatus" AS ENUM ('PENDING','QUEUED','PROCESSING','SUCCEEDED','FAILED');
CREATE TYPE "TransactionType" AS ENUM ('CREDIT','DEBIT');
CREATE TABLE users (
 id uuid PRIMARY KEY, name text NOT NULL, token_hash text NOT NULL UNIQUE,
 balance bigint NOT NULL DEFAULT 0 CHECK (balance BETWEEN 0 AND 1000000000000),
 created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE payment_requests (
 id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id) ON UPDATE CASCADE,
 amount bigint NOT NULL CHECK (amount BETWEEN 1 AND 1000000000000), reference text NOT NULL,
 description text NOT NULL, idempotency_key text NOT NULL, request_hash text NOT NULL,
 status "PaymentStatus" NOT NULL DEFAULT 'PENDING', attempt integer NOT NULL DEFAULT 1 CHECK (attempt BETWEEN 1 AND 4),
 failure_reason text, created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 updated_at timestamptz(3) NOT NULL, UNIQUE(user_id,idempotency_key),
 CHECK ((status = 'FAILED') = (failure_reason IS NOT NULL))
);
CREATE INDEX payment_requests_user_id_created_at_id_idx ON payment_requests(user_id,created_at,id);
CREATE INDEX payment_requests_status_updated_at_idx ON payment_requests(status,updated_at);
CREATE TABLE transactions (
 id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id) ON UPDATE CASCADE,
 payment_id uuid UNIQUE REFERENCES payment_requests(id) ON UPDATE CASCADE, credit_key text,
 amount bigint NOT NULL CHECK (amount BETWEEN 1 AND 1000000000000), type "TransactionType" NOT NULL,
 reference text NOT NULL, created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 UNIQUE(user_id,credit_key),
 CHECK ((type='DEBIT' AND payment_id IS NOT NULL AND credit_key IS NULL) OR
        (type='CREDIT' AND payment_id IS NULL AND credit_key IS NOT NULL))
);
CREATE INDEX transactions_user_id_created_at_id_idx ON transactions(user_id,created_at,id);
CREATE INDEX transactions_created_at_type_idx ON transactions(created_at,type);
CREATE TABLE payment_events (
 id bigserial PRIMARY KEY, payment_id uuid NOT NULL REFERENCES payment_requests(id) ON UPDATE CASCADE,
 type text NOT NULL, attempt integer NOT NULL CHECK (attempt BETWEEN 1 AND 4), reason text,
 created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX payment_events_payment_id_id_idx ON payment_events(payment_id,id);
CREATE TABLE outbox (
 id uuid PRIMARY KEY, payment_id uuid NOT NULL REFERENCES payment_requests(id) ON UPDATE CASCADE,
 attempt integer NOT NULL CHECK (attempt BETWEEN 1 AND 4), available_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 published_at timestamptz(3), UNIQUE(payment_id,attempt)
);
CREATE INDEX outbox_published_at_available_at_idx ON outbox(published_at,available_at);
```

### `prisma/migrations/migration_lock.toml`
```toml
provider = "postgresql"
```

### `prisma/reconcile.sql`
```sql
-- Each query must return zero rows. Run on a consistent snapshot.
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT u.id, u.balance, COALESCE(SUM(CASE WHEN t.type='CREDIT' THEN t.amount ELSE -t.amount END),0) AS ledger_balance
FROM users u LEFT JOIN transactions t ON t.user_id=u.id GROUP BY u.id,u.balance
HAVING u.balance <> COALESCE(SUM(CASE WHEN t.type='CREDIT' THEN t.amount ELSE -t.amount END),0);
SELECT p.id,p.status,t.id AS debit_id FROM payment_requests p LEFT JOIN transactions t ON t.payment_id=p.id
WHERE (p.status='SUCCEEDED' AND (t.id IS NULL OR t.user_id<>p.user_id OR t.amount<>p.amount OR t.reference<>p.reference))
OR (p.status<>'SUCCEEDED' AND t.id IS NOT NULL);
SELECT p.id,p.attempt FROM payment_requests p LEFT JOIN outbox o ON o.payment_id=p.id AND o.attempt=p.attempt
WHERE p.status='QUEUED' AND o.id IS NULL;
COMMIT;
```

### `prisma/schema.prisma`
```prisma
generator client {
  provider = "prisma-client-js"
}
datasource db {
  provider = "postgresql"
  url      = env("DATABASE_URL")
}
enum PaymentStatus {
  PENDING
  QUEUED
  PROCESSING
  SUCCEEDED
  FAILED
}
enum TransactionType {
  CREDIT
  DEBIT
}
model User {
  id           String @id @default(uuid()) @db.Uuid
  name         String
  tokenHash    String @unique @map("token_hash")
  balance      BigInt @default(0)
  createdAt    DateTime @default(now()) @map("created_at") @db.Timestamptz(3)
  payments     PaymentRequest[]
  transactions Transaction[]
  @@map("users")
}
model PaymentRequest {
  id             String @id @default(uuid()) @db.Uuid
  userId         String @map("user_id") @db.Uuid
  user           User @relation(fields: [userId], references: [id])
  amount         BigInt
  reference      String
  description    String
  idempotencyKey String @map("idempotency_key")
  requestHash    String @map("request_hash")
  status         PaymentStatus @default(PENDING)
  attempt        Int @default(1)
  failureReason  String? @map("failure_reason")
  createdAt      DateTime @default(now()) @map("created_at") @db.Timestamptz(3)
  updatedAt      DateTime @updatedAt @map("updated_at") @db.Timestamptz(3)
  events         PaymentEvent[]
  transaction    Transaction?
  outbox         Outbox[]
  @@unique([userId, idempotencyKey])
  @@index([userId, createdAt, id])
  @@index([status, updatedAt])
  @@map("payment_requests")
}
model Transaction {
  id           String @id @default(uuid()) @db.Uuid
  userId       String @map("user_id") @db.Uuid
  user         User @relation(fields: [userId], references: [id])
  paymentId    String? @unique @map("payment_id") @db.Uuid
  payment      PaymentRequest? @relation(fields: [paymentId], references: [id])
  creditKey    String? @map("credit_key")
  amount       BigInt
  type         TransactionType
  reference    String
  createdAt    DateTime @default(now()) @map("created_at") @db.Timestamptz(3)
  @@unique([userId, creditKey])
  @@index([userId, createdAt, id])
  @@index([createdAt, type])
  @@map("transactions")
}
model PaymentEvent {
  id        BigInt @id @default(autoincrement())
  paymentId String @map("payment_id") @db.Uuid
  payment   PaymentRequest @relation(fields: [paymentId], references: [id])
  type      String
  attempt   Int
  reason    String?
  createdAt DateTime @default(now()) @map("created_at") @db.Timestamptz(3)
  @@index([paymentId, id])
  @@map("payment_events")
}
model Outbox {
  id          String @id @default(uuid()) @db.Uuid
  paymentId   String @map("payment_id") @db.Uuid
  payment     PaymentRequest @relation(fields: [paymentId], references: [id])
  attempt     Int
  availableAt DateTime @default(now()) @map("available_at") @db.Timestamptz(3)
  publishedAt DateTime? @map("published_at") @db.Timestamptz(3)
  @@unique([paymentId, attempt])
  @@index([publishedAt, availableAt])
  @@map("outbox")
}
```

### `public/admin.html`
```html
<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Credit Payments | Admin</title>
<style>body{font:16px system-ui;max-width:1000px;margin:40px auto;padding:0 20px;background:#f5f7fa;color:#17233a}section{background:white;border:1px solid #d5dce7;border-radius:10px;padding:20px;margin:16px 0}input,select,button{font:inherit;padding:9px;margin:4px;max-width:95%}button{background:#193a65;color:white;border:0;border-radius:5px;cursor:pointer}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#eef2f6;padding:12px}label{display:inline-block}small{color:#41536a}table{width:100%;border-collapse:collapse}td,th{text-align:left;padding:8px;border-bottom:1px solid #ddd}h1{margin-bottom:4px}</style></head>
<body><h1>Credit Payments / Admin</h1><small>Amounts are integer minor units. Reports use UTC. Credentials stay in this page's memory.</small>
<section><h2>Session</h2><label>Admin token <input id="token" type="password" autocomplete="off"></label><button id="connect">Load users</button><button id="logout">Clear session</button><p id="status" role="status"></p></section>
<section><h2>Accounts</h2><label>Name <input id="name" maxlength="100"></label><button id="create">Create account</button><pre id="created"></pre><div id="users"></div><button id="prev">Previous</button><button id="next">Next</button></section>
<section><h2>User details and usage</h2><label>User ID <input id="user"></label><button id="details">Load details</button><pre id="detailOutput"></pre><label>Credit amount <input id="amount" type="number" min="1" max="1000000000000"></label><label>Reference <input id="reference"></label><label>Idempotency key <input id="key"></label><button id="credit">Credit account</button><pre id="creditOutput"></pre><div id="transactions"></div><button id="txPrev">Previous transactions</button><button id="txNext">Next transactions</button></section>
<section><h2>Aggregate report</h2><label>From (UTC) <input id="from" type="date"></label><label>To (exclusive) <input id="to" type="date"></label><select id="period"><option value="day">Daily</option><option value="month">Monthly</option><option value="year">Yearly</option></select><button id="report">Run report</button><div id="reportOutput"></div></section>
<script src="/admin.js" defer></script></body></html>
```

### `public/admin.js`
```javascript
'use strict';
const $=id=>document.getElementById(id);
let skip=0,txSkip=0,selected='';
const take=50;
const show=(id,data)=>{$(id).textContent=JSON.stringify(data,null,2);};
function table(id,rows,keys,choose){
  const t=document.createElement('table'),h=t.insertRow();
  for(const key of keys){const th=document.createElement('th');th.textContent=key;h.append(th);}
  for(const row of rows){const r=t.insertRow();for(const key of keys)r.insertCell().textContent=String(row[key]??'');if(choose){const b=document.createElement('button');b.textContent='Select';b.onclick=()=>{$('user').value=row.id;run(details);};r.insertCell().append(b);}}
  $(id).replaceChildren(t);
}
async function api(path,method='GET',body,key){
  const headers={Authorization:`Bearer ${$('token').value}`};
  if(body)headers['Content-Type']='application/json';if(key)headers['Idempotency-Key']=key;
  const r=await fetch('/v1/admin'+path,{method,headers,body:body?JSON.stringify(body):undefined,cache:'no-store'});
  const data=await r.json();if(!r.ok)throw Error(`${r.status}: ${JSON.stringify(data.message)}`);return data;
}
async function run(fn){try{$('status').textContent='Loading…';await fn();$('status').textContent='Ready';}catch(e){$('status').textContent=e.message;}}
const bind=(id,fn)=>{$(id).onclick=()=>run(fn);};
async function users(){const rows=await api(`/users?skip=${skip}&take=${take}`);table('users',rows,['id','name','balance'],true);$('prev').disabled=skip===0;$('next').disabled=rows.length<take;}
async function transactions(){const rows=await api(`/users/${encodeURIComponent(selected)}/transactions?skip=${txSkip}&take=${take}`);table('transactions',rows,['createdAt','type','amount','reference','paymentId']);$('txPrev').disabled=txSkip===0;$('txNext').disabled=rows.length<take;}
async function details(){selected=$('user').value.trim();txSkip=0;const path='/users/'+encodeURIComponent(selected);const [user,usage]=await Promise.all([api(path),api(path+'/usage')]);show('detailOutput',{user,usage:usage[0]});await transactions();}
bind('connect',async()=>{skip=0;await users();});bind('prev',async()=>{skip=Math.max(0,skip-take);await users();});bind('next',async()=>{skip+=take;await users();});
bind('create',async()=>{show('created',await api('/users','POST',{name:$('name').value}));skip=0;await users();});
bind('details',details);bind('txPrev',async()=>{txSkip=Math.max(0,txSkip-take);await transactions();});bind('txNext',async()=>{txSkip+=take;await transactions();});
bind('credit',async()=>{const id=$('user').value.trim();show('creditOutput',await api(`/users/${encodeURIComponent(id)}/credits`,'POST',{amount:Number($('amount').value),reference:$('reference').value},$('key').value));$('key').value=crypto.randomUUID();await details();});
bind('report',async()=>{const params=new URLSearchParams({period:$('period').value,from:$('from').value+'T00:00:00Z',to:$('to').value+'T00:00:00Z'});table('reportOutput',await api('/reports?'+params),['period','credits','debits','transactions']);});
$('logout').onclick=()=>{location.reload();};$('key').value=crypto.randomUUID();$('from').value=new Date(Date.now()-30*86400000).toISOString().slice(0,10);$('to').value=new Date(Date.now()+86400000).toISOString().slice(0,10);
```

### `src/api.ts`
```typescript
import 'reflect-metadata';
import { Module, ValidationPipe } from '@nestjs/common';
import { APP_GUARD, NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import helmet from 'helmet';
import { Database } from './infrastructure/database';
import { RateLimit } from './infrastructure/redis';
import { Accounts } from './application/accounts';
import { Payments } from './application/payments';
import { Reports } from './application/reports';
import { AuthGuard } from './http/auth';
import { PaymentController, AdminController, PublicController } from './http/controllers';
@Module({controllers:[PaymentController,AdminController,PublicController],providers:[Database,RateLimit,Accounts,Payments,Reports,{provide:APP_GUARD,useClass:AuthGuard}]})
class ApiModule {}
async function main() {
  const app = await NestFactory.create<NestExpressApplication>(ApiModule, {bodyParser:false});
  app.useBodyParser('json',{limit:'32kb'});
  app.use(helmet({contentSecurityPolicy:{directives:{upgradeInsecureRequests:null}}}));
  app.use((_req:unknown,res:{setHeader:(k:string,v:string)=>void},next:()=>void)=>{res.setHeader('Cache-Control','no-store');next();});
  app.getHttpAdapter().getInstance().set('json replacer',(_key:string,value:unknown)=>typeof value==='bigint'?value.toString():value);
  app.useGlobalPipes(new ValidationPipe({whitelist:true,forbidNonWhitelisted:true,transform:true}));
  app.enableShutdownHooks();
  await app.listen(Number(process.env.PORT ?? 3000),'0.0.0.0');
}
void main().catch(error=>{console.error('API startup failed',error instanceof Error?error.name:'unknown');process.exit(1);});
```

### `src/application/accounts.ts`
```typescript
import { Injectable, NotFoundException, ConflictException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { Database, lockUser } from '../infrastructure/database';
import { MAX_AMOUNT, sha256 } from '../domain/payment';
const publicUser = { id: true, name: true, balance: true, createdAt: true } as const;
@Injectable()
export class Accounts {
  constructor(private readonly db: Database) {}
  async create(name: string) {
    const token = randomBytes(32).toString('hex');
    const user = await this.db.user.create({ data: { name, tokenHash: sha256(token) }, select: publicUser });
    return { ...user, token };
  }
  async get(id: string) {
    const user = await this.db.user.findUnique({ where: { id }, select: publicUser });
    if (!user) throw new NotFoundException('User not found');
    return user;
  }
  async credit(userId: string, amount: number, reference: string, key: string) {
    return this.db.atomic(async tx => {
      if (!await lockUser(tx, userId)) throw new NotFoundException('User not found');
      const existing = await tx.transaction.findUnique({ where: { userId_creditKey: { userId, creditKey: key } } });
      if (existing) {
        if (existing.amount !== BigInt(amount) || existing.reference !== reference) throw new ConflictException('Idempotency key payload mismatch');
        return existing;
      }
      const updated = await tx.user.updateMany({ where: { id: userId, balance: { lte: BigInt(MAX_AMOUNT - amount) } }, data: { balance: { increment: BigInt(amount) } } });
      if (!updated.count) throw new ConflictException('Balance limit exceeded');
      return tx.transaction.create({ data: { userId, amount: BigInt(amount), reference, creditKey: key, type: 'CREDIT' } });
    });
  }
  list(skip: number, take: number) { return this.db.user.findMany({ skip, take, orderBy: [{createdAt:'desc'},{id:'desc'}], select: publicUser }); }
  transactions(userId: string, skip: number, take: number) {
    return this.db.transaction.findMany({ where: { userId }, skip, take, orderBy: [{createdAt:'desc'},{id:'desc'}] });
  }
}
```

### `src/application/payments.ts`
```typescript
import { Injectable, ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Database, lockUser, lockPayment } from '../infrastructure/database';
import { Job, sha256, isTerminal, MAX_ATTEMPTS, retryDelay, shouldSimulateFailure, SimulatedTechnicalError } from '../domain/payment';
type Submission = { userId: string; amount: number; reference: string; description: string };
async function event(tx: Prisma.TransactionClient, paymentId: string, attempt: number, type: string, reason?: string) {
  await tx.paymentEvent.create({ data: { paymentId, attempt, type, reason } });
}
async function enqueue(tx: Prisma.TransactionClient, paymentId: string, attempt: number, availableAt = new Date()) {
  await tx.outbox.create({ data: { paymentId, attempt, availableAt } });
  await event(tx, paymentId, attempt, 'QUEUED');
}
@Injectable()
export class Payments {
  constructor(private readonly db: Database) {}
  submit(input: Submission, key: string) {
    const { userId, amount, reference, description } = input;
    const requestHash = sha256(JSON.stringify([userId, amount, reference, description]));
    return this.db.atomic(async tx => {
      if (!await lockUser(tx, userId)) throw new NotFoundException('User not found');
      const existing = await tx.paymentRequest.findUnique({ where: { userId_idempotencyKey: { userId, idempotencyKey: key } } });
      if (existing) {
        if (existing.requestHash !== requestHash) throw new ConflictException('Idempotency key payload mismatch');
        return existing;
      }
      const p = await tx.paymentRequest.create({ data: { userId, amount: BigInt(amount), reference, description, idempotencyKey: key, requestHash } });
      await event(tx, p.id, 1, 'CREATED');
      await enqueue(tx, p.id, 1);
      return tx.paymentRequest.update({ where: { id: p.id }, data: { status: 'QUEUED' } });
    });
  }
  async get(id: string, userId?: string) {
    const p = await this.db.paymentRequest.findFirst({ where: { id, ...(userId ? {userId} : {}) }, include: { events: { orderBy: { id: 'asc' } }, transaction: true } });
    if (!p) throw new NotFoundException('Payment not found');
    return p;
  }
  async process(job: Job) {
    await this.db.atomic(async tx => {
      const p = await lockPayment(tx, job.paymentId);
      if (!p || isTerminal(p.status) || p.attempt !== job.attempt) return;
      await tx.paymentRequest.update({ where: { id: p.id }, data: { status: 'PROCESSING' } });
      await event(tx, p.id, p.attempt, 'PROCESSING_STARTED');
      // A conditional UPDATE is evaluated against the current locked row by PostgreSQL.
      const debit = await tx.user.updateMany({ where: { id: p.userId, balance: { gte: p.amount } }, data: { balance: { decrement: p.amount } } });
      if (!debit.count) {
        await tx.paymentRequest.update({ where: { id: p.id }, data: { status: 'FAILED', failureReason: 'INSUFFICIENT_FUNDS' } });
        await event(tx, p.id, p.attempt, 'FAILED', 'INSUFFICIENT_FUNDS');
        return;
      }
      // Failure after the tentative debit proves that rollback restores the balance.
      if (shouldSimulateFailure(p.id, p.reference, p.amount, p.attempt, process.env.SIMULATE_FAILURES === 'true')) throw new SimulatedTechnicalError('Simulated transient error');
      await tx.transaction.create({ data: { userId: p.userId, paymentId: p.id, amount: p.amount, reference: p.reference, type: 'DEBIT' } });
      await tx.paymentRequest.update({ where: { id: p.id }, data: { status: 'SUCCEEDED' } });
      await event(tx, p.id, p.attempt, 'SUCCEEDED');
    });
  }
  async recordFailure(job: Job, retryable: boolean, reason: string) {
    await this.db.atomic(async tx => {
      const p = await lockPayment(tx, job.paymentId);
      if (!p || isTerminal(p.status) || p.attempt !== job.attempt) return;
      // Original transaction rolled back; record its attempted execution durably here.
      await event(tx, p.id, p.attempt, 'PROCESSING_STARTED', 'ATTEMPT_ROLLED_BACK_OR_INTERRUPTED');
      await event(tx, p.id, p.attempt, 'ATTEMPT_ERROR', reason);
      if (retryable && p.attempt < MAX_ATTEMPTS) {
        const next = p.attempt + 1;
        await event(tx, p.id, p.attempt, 'RETRY_TRIGGERED', reason);
        await tx.paymentRequest.update({ where: { id: p.id }, data: { status: 'QUEUED', attempt: next } });
        await enqueue(tx, p.id, next, new Date(Date.now() + retryDelay(p.attempt)));
      } else {
        const failureReason = retryable ? 'TECHNICAL_RETRIES_EXHAUSTED' : 'UNEXPECTED_ERROR';
        await tx.paymentRequest.update({ where: { id: p.id }, data: { status: 'FAILED', failureReason } });
        await event(tx, p.id, p.attempt, 'FAILED', failureReason);
      }
    });
  }
}
```

### `src/application/reports.ts`
```typescript
import { Injectable } from '@nestjs/common';
import { Database } from '../infrastructure/database';
@Injectable()
export class Reports {
  constructor(private readonly db: Database) {}
  aggregate(period: 'day'|'month'|'year', from: Date, to: Date) {
    return this.db.$queryRaw`SELECT date_trunc(${period}::text, created_at AT TIME ZONE 'UTC')::text AS period,
      COALESCE(SUM(amount) FILTER (WHERE type='CREDIT'),0)::text AS credits,
      COALESCE(SUM(amount) FILTER (WHERE type='DEBIT'),0)::text AS debits,
      COUNT(*)::text AS transactions FROM transactions WHERE created_at >= ${from} AND created_at < ${to}
      GROUP BY 1 ORDER BY 1`;
  }
  usage(userId: string) {
    return this.db.$queryRaw`SELECT COALESCE(SUM(amount) FILTER (WHERE type='CREDIT'),0)::text AS credits,
      COALESCE(SUM(amount) FILTER (WHERE type='DEBIT'),0)::text AS debits,
      COUNT(*) FILTER (WHERE type='DEBIT')::text AS payment_count FROM transactions WHERE user_id=${userId}::uuid`;
  }
}
```

### `src/domain/payment.ts`
```typescript
import { createHash } from 'node:crypto';

export const MAX_AMOUNT = 1_000_000_000_000;
export const MAX_ATTEMPTS = 4;
export const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');
export const retryDelay = (attempt: number): number => 1000 * 2 ** (attempt - 1);
export type Job = { paymentId: string; attempt: number };
export const isTerminal = (status: string): boolean => status === 'SUCCEEDED' || status === 'FAILED';
export function isJob(value: unknown): value is Job {
  if (!value || typeof value !== 'object') return false;
  const j = value as Job;
  return typeof j.paymentId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(j.paymentId)
    && Number.isInteger(j.attempt) && j.attempt >= 1 && j.attempt <= MAX_ATTEMPTS;
}
export function shouldSimulateFailure(id: string, reference: string, amount: bigint, attempt: number, enabled: boolean): boolean {
  if (!enabled) return false;
  if (reference.toUpperCase().includes('FAIL')) return true;
  const probability = Math.min(0.65, Math.max(0, (Number(amount) - 1000) / 100_000));
  const sample = parseInt(sha256(`${id}:${attempt}`).slice(0, 8), 16) / 2 ** 32;
  return sample < probability;
}
export class SimulatedTechnicalError extends Error {}
export function isTechnical(error: unknown): boolean {
  if (error instanceof SimulatedTechnicalError) return true;
  if (!error || typeof error !== 'object') return false;
  const e = error as { code?: string; errorCode?: string; meta?: { code?: string } };
  return ['P1001','P1002','P1008','P1017','P2024','P2028','P2034'].includes(e.code ?? e.errorCode ?? '') ||
    ['40001','40P01','55P03','57014','08006'].includes(e.meta?.code ?? '');
}
```

### `src/http/auth.ts`
```typescript
import { CanActivate, ExecutionContext, Injectable, SetMetadata, UnauthorizedException, ForbiddenException, ServiceUnavailableException, HttpException, createParamDecorator } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { timingSafeEqual } from 'node:crypto';
import { Request } from 'express';
import { Database } from '../infrastructure/database';
import { RateLimit } from '../infrastructure/redis';
import { adminToken } from '../infrastructure/config';
import { sha256 } from '../domain/payment';
export const Access = (role: 'public'|'admin'|'user') => SetMetadata('access', role);
export type Identity = { role: 'admin'|'user'; userId?: string };
type AuthRequest = Request & { identity: Identity };
export const Actor = createParamDecorator((_data: unknown, ctx: ExecutionContext) => ctx.switchToHttp().getRequest<AuthRequest>().identity);
@Injectable()
export class AuthGuard implements CanActivate {
  private readonly adminHash = Buffer.from(sha256(adminToken()), 'hex');
  constructor(private readonly reflector: Reflector, private readonly db: Database, private readonly rate: RateLimit) {}
  async canActivate(ctx: ExecutionContext) {
    const access = this.reflector.getAllAndOverride<string>('access', [ctx.getHandler(),ctx.getClass()]) ?? 'user';
    if (access === 'public') return true;
    const req = ctx.switchToHttp().getRequest<AuthRequest>();
    const match = /^Bearer ([!-~]{32,256})$/.exec(req.headers.authorization ?? '');
    if (!match) throw new UnauthorizedException();
    const hash = sha256(match[1]);
    if (timingSafeEqual(Buffer.from(hash,'hex'), this.adminHash)) req.identity = { role: 'admin' };
    else {
      const user = await this.db.user.findUnique({ where: { tokenHash: hash }, select: { id: true } });
      if (!user) throw new UnauthorizedException();
      req.identity = { role: 'user', userId: user.id };
    }
    if (access === 'admin' && req.identity.role !== 'admin') throw new ForbiddenException();
    let allowed: boolean;
    try { allowed = await this.rate.allow(req.identity.userId ?? 'admin', req.identity.role === 'admin' ? 1000 : 600); }
    catch { throw new ServiceUnavailableException('Rate limiter unavailable'); }
    if (!allowed) throw new HttpException('Rate limit exceeded', 429);
    return true;
  }
}
```

### `src/http/controllers.ts`
```typescript
import { Controller, Get, Post, Body, Param, Query, Headers, Header, HttpCode, ParseUUIDPipe, ForbiddenException, BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Accounts } from '../application/accounts';
import { Payments } from '../application/payments';
import { Reports } from '../application/reports';
import { Database } from '../infrastructure/database';
import { RateLimit } from '../infrastructure/redis';
import { Access, Actor, Identity } from './auth';
import { CreateUserDto, CreditDto, PaymentDto, PageDto, ReportDto } from './dto';
function key(value: string | undefined) {
  if (!value || !/^[A-Za-z0-9._:-]{8,128}$/.test(value)) throw new BadRequestException('Valid Idempotency-Key required (8-128 characters)');
  return value;
}
function own(actor: Identity, userId: string) {
  if (actor.role !== 'admin' && actor.userId !== userId) throw new ForbiddenException();
}
@Controller('v1')
export class PaymentController {
  constructor(private readonly accounts: Accounts, private readonly payments: Payments) {}
  @Post('payments') @HttpCode(202)
  submit(@Body() body: PaymentDto, @Headers('idempotency-key') k: string, @Actor() actor: Identity) {
    own(actor, body.userId); return this.payments.submit(body,key(k));
  }
  @Get('payments/:id')
  get(@Param('id',new ParseUUIDPipe({version:'4'})) id: string,@Actor() actor: Identity) {
    return this.payments.get(id,actor.role === 'user' ? actor.userId : undefined);
  }
  @Get('users/:id/balance')
  balance(@Param('id',new ParseUUIDPipe({version:'4'})) id: string,@Actor() actor: Identity) {
    own(actor,id); return this.accounts.get(id);
  }
}
@Controller('v1/admin') @Access('admin')
export class AdminController {
  constructor(private readonly accounts: Accounts,private readonly reports: Reports) {}
  @Post('users') create(@Body() body: CreateUserDto) { return this.accounts.create(body.name); }
  @Post('users/:id/credits') @HttpCode(200)
  credit(@Param('id',new ParseUUIDPipe({version:'4'})) id:string,@Body() body: CreditDto,@Headers('idempotency-key') k:string) {
    return this.accounts.credit(id,body.amount,body.reference,key(k));
  }
  @Get('users') list(@Query() q:PageDto) { return this.accounts.list(q.skip,q.take); }
  @Get('users/:id') details(@Param('id',new ParseUUIDPipe({version:'4'})) id:string) { return this.accounts.get(id); }
  @Get('users/:id/transactions') async transactions(@Param('id',new ParseUUIDPipe({version:'4'})) id:string,@Query() q:PageDto) {
    await this.accounts.get(id); return this.accounts.transactions(id,q.skip,q.take);
  }
  @Get('users/:id/usage') async usage(@Param('id',new ParseUUIDPipe({version:'4'})) id:string) {
    await this.accounts.get(id); return this.reports.usage(id);
  }
  @Get('reports') aggregate(@Query() q:ReportDto) {
    const from = new Date(q.from), to = new Date(q.to);
    if (!Number.isFinite(+from) || !Number.isFinite(+to) || from >= to || +to - +from > 3660*86400000) throw new BadRequestException('Invalid report range (maximum 10 years)');
    return this.reports.aggregate(q.period,from,to);
  }
}
@Controller() @Access('public')
export class PublicController {
  constructor(private readonly db:Database,private readonly rate:RateLimit) {}
  @Get('health/live') live() { return {status:'ok'}; }
  @Get('health/ready') async ready() {
    try { await Promise.all([this.db.$queryRaw`SELECT 1`,this.rate.ping()]); return {status:'ready'}; }
    catch { throw new ServiceUnavailableException('Dependency unavailable'); }
  }
  @Get('admin') @Header('Content-Type','text/html; charset=utf-8') admin() { return readFileSync(join(process.cwd(),'public/admin.html'),'utf8'); }
  @Get('admin.js') @Header('Content-Type','application/javascript; charset=utf-8') script() { return readFileSync(join(process.cwd(),'public/admin.js'),'utf8'); }
}
```

### `src/http/dto.ts`
```typescript
import { IsInt, IsString, IsUUID, Length, Max, Min, IsOptional, IsIn, IsISO8601 } from 'class-validator';
import { Type } from 'class-transformer';
import { MAX_AMOUNT } from '../domain/payment';
export class PaymentDto {
  @IsUUID('4') userId!: string;
  @IsInt() @Min(1) @Max(MAX_AMOUNT) amount!: number;
  @IsString() @Length(1,128) reference!: string;
  @IsString() @Length(1,512) description!: string;
}
export class CreditDto {
  @IsInt() @Min(1) @Max(MAX_AMOUNT) amount!: number;
  @IsString() @Length(1,128) reference!: string;
}
export class CreateUserDto { @IsString() @Length(1,100) name!: string; }
export class PageDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) @Max(100000) skip = 0;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) take = 50;
}
export class ReportDto {
  @IsIn(['day','month','year']) period!: 'day'|'month'|'year';
  @IsISO8601({strict:true,strictSeparator:true}) from!: string;
  @IsISO8601({strict:true,strictSeparator:true}) to!: string;
}
```

### `src/infrastructure/config.ts`
```typescript
export function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}
export function adminToken(): string {
  const token = required('ADMIN_TOKEN');
  if (token.length < 32 || token.startsWith('replace-with')) throw new Error('Set a random ADMIN_TOKEN (32+ characters)');
  return token;
}
```

### `src/infrastructure/database.ts`
```typescript
import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { PrismaClient, Prisma } from '@prisma/client';
@Injectable()
export class Database extends PrismaClient implements OnModuleDestroy {
  async onModuleDestroy() { await this.$disconnect(); }
  atomic<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return this.$transaction(fn, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, maxWait: 5000, timeout: 10000 });
  }
}
export async function lockUser(tx: Prisma.TransactionClient, id: string) {
  const rows = await tx.$queryRaw<{id:string}[]>`SELECT id FROM users WHERE id=${id}::uuid FOR UPDATE`;
  return rows.length > 0;
}
export async function lockPayment(tx: Prisma.TransactionClient, id: string) {
  await tx.$queryRaw`SELECT id FROM payment_requests WHERE id=${id}::uuid FOR UPDATE`;
  return tx.paymentRequest.findUnique({ where: { id } });
}
```

### `src/infrastructure/redis.ts`
```typescript
import { Injectable, OnModuleDestroy } from '@nestjs/common';
import Redis from 'ioredis';
import { required } from './config';
@Injectable()
export class RateLimit implements OnModuleDestroy {
  private readonly redis = new Redis(required('REDIS_URL'), { connectTimeout: 2000, commandTimeout: 1500, maxRetriesPerRequest: 1, enableOfflineQueue: false });
  constructor() { this.redis.on('error', () => { /* readiness reports outages */ }); }
  async allow(identity: string, limit: number) {
    const result = await this.redis.eval(`local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],60) end; return n`, 1, `credit:rate:${identity}`);
    return Number(result) <= limit;
  }
  ping() { return this.redis.ping(); }
  onModuleDestroy() { this.redis.disconnect(); }
}
```

### `src/worker/broker.ts`
```typescript
import amqp, { Channel, ConfirmChannel } from 'amqplib';
import { Job } from '../domain/payment';
export const QUEUE = 'credit.payments.v1';
export const DLQ = 'credit.payments.invalid.v1';
export async function topology(channel: Channel) {
  await channel.assertQueue(DLQ,{durable:true,arguments:{'x-queue-type':'quorum'}});
  await channel.assertQueue(QUEUE,{durable:true,arguments:{'x-queue-type':'quorum','x-delivery-limit':-1,'x-dead-letter-exchange':'','x-dead-letter-routing-key':DLQ}});
}
export async function connect(url:string) { return amqp.connect(url,{timeout:5000}); }
export async function publish(channel:ConfirmChannel,job:Job,id:string) {
  let returned = false;
  const onReturn = () => { returned = true; };
  channel.on('return',onReturn);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      new Promise<void>((resolve,reject)=>{
        channel.sendToQueue(QUEUE,Buffer.from(JSON.stringify(job)),{persistent:true,mandatory:true,contentType:'application/json',messageId:id},err=>err?reject(err):resolve());
      }),
      new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error('Publisher confirm timeout')),2500);})
    ]);
    if(returned) throw new Error('Unroutable job');
  } finally { if(timer) clearTimeout(timer); channel.removeListener('return',onReturn); }
}
```

### `src/worker/runner.ts`
```typescript
import { Injectable, Logger } from '@nestjs/common';
import { ConfirmChannel, ConsumeMessage } from 'amqplib';
import { Database } from '../infrastructure/database';
import { Payments } from '../application/payments';
import { isJob, isTechnical } from '../domain/payment';
import { required } from '../infrastructure/config';
import { connect, topology, publish, QUEUE } from './broker';
const sleep = (ms:number) => new Promise<void>(resolve=>setTimeout(resolve,ms));
@Injectable()
export class Runner {
  private readonly logger = new Logger(Runner.name);
  private stopping = false;
  private stopSession?: () => void;
  constructor(private readonly db:Database,private readonly payments:Payments) {}
  stop() { this.stopping=true; this.stopSession?.(); }
  private async relay(channel:ConfirmChannel) {
    return this.db.atomic(async tx=>{
      const rows = await tx.$queryRaw<{id:string;payment_id:string;attempt:number}[]>`SELECT id,payment_id,attempt FROM outbox WHERE published_at IS NULL AND available_at <= NOW() ORDER BY available_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`;
      const row=rows[0]; if(!row) return false;
      await publish(channel,{paymentId:row.payment_id,attempt:row.attempt},row.id);
      await tx.outbox.update({where:{id:row.id},data:{publishedAt:new Date()}});
      return true;
    });
  }
  private async handle(message:ConsumeMessage) {
    let job:unknown;
    try { job=JSON.parse(message.content.toString()); } catch { return false; }
    if(!isJob(job)) return false;
    try { await this.payments.process(job); }
    catch(error) {
      const retryable=isTechnical(error);
      this.logger.warn(`Payment ${job.paymentId} attempt ${job.attempt} failed; retryable=${retryable}`);
      await this.payments.recordFailure(job,retryable,retryable?'TECHNICAL_ERROR':'UNEXPECTED_ERROR');
    }
    return true;
  }
  async run() {
    while(!this.stopping) {
      let connection: Awaited<ReturnType<typeof connect>> | undefined;
      let consumer: Awaited<ReturnType<Awaited<ReturnType<typeof connect>>['createChannel']>> | undefined;
      let consumerTag: string | undefined;
      const active=new Set<Promise<void>>();
      let ended=false;
      let signal!:()=>void;
      const end=new Promise<void>(resolve=>{signal=()=>{ended=true;resolve();};});
      this.stopSession=signal;
      try {
        connection=await connect(required('AMQP_URL'));
        connection.on('error',signal); connection.on('close',signal);
        const publisher=await connection.createConfirmChannel();
        publisher.on('error',signal); publisher.on('close',signal);
        consumer=await connection.createChannel();
        consumer.on('error',signal); consumer.on('close',signal);
        await topology(publisher); await topology(consumer);
        await consumer.prefetch(16);
        const channel=consumer;
        const subscription=await channel.consume(QUEUE,msg=>{
          if(!msg) {signal();return;}
          const task=(async()=>{
            try {
              if(await this.handle(msg)) channel.ack(msg);
              else channel.reject(msg,false);
            } catch {
              // If failure bookkeeping cannot commit, leave delivery retryable.
              await sleep(1000);
              try {channel.nack(msg,false,true);} catch {signal();}
            }
          })();
          active.add(task); void task.finally(()=>active.delete(task));
        },{noAck:false});
        consumerTag=subscription.consumerTag;
        this.logger.log('Worker connected');
        while(!ended&&!this.stopping) {
          const sent=await this.relay(publisher);
          if(!sent) await Promise.race([sleep(150),end]);
        }
      } catch { this.logger.warn('Worker session interrupted; reconnecting'); }
      finally {
        if(consumer&&consumerTag) {try {await consumer.cancel(consumerTag);} catch { /* connection lost */ }}
        await Promise.allSettled([...active]);
        if(connection) {try {await connection.close();} catch { /* already closed */ }}
        this.stopSession=undefined;
      }
      if(!this.stopping) await sleep(1000);
    }
  }
}
```

### `src/worker.ts`
```typescript
import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Database } from './infrastructure/database';
import { Payments } from './application/payments';
import { Runner } from './worker/runner';
@Module({providers:[Database,Payments,Runner]}) class WorkerModule {}
async function main() {
  const app=await NestFactory.createApplicationContext(WorkerModule);
  const runner=app.get(Runner);
  process.once('SIGTERM',()=>runner.stop()); process.once('SIGINT',()=>runner.stop());
  try {await runner.run();} finally {await app.close();}
}
void main().catch(()=>{console.error('Worker fatal error');process.exit(1);});
```

### `test/domain.test.cjs`
```javascript
const {test}=require('node:test');const assert=require('node:assert/strict');
const {isJob,isTerminal,retryDelay,shouldSimulateFailure,isTechnical,SimulatedTechnicalError,sha256}=require('../dist/domain/payment');
const id='c67a9e85-2aad-4e8d-a5af-a781822d64d1';
test('validates job generation and UUID',()=>{assert.equal(isJob({paymentId:id,attempt:1}),true);for(const v of [null,{}, {paymentId:id,attempt:0},{paymentId:id,attempt:5},{paymentId:'bad',attempt:1},{paymentId:id,attempt:1.5}])assert.equal(isJob(v),false);});
test('bounded exponential retry delays',()=>assert.deepEqual([1,2,3].map(retryDelay),[1000,2000,4000]));
test('simulation is opt-in and forced failure is deterministic',()=>{assert.equal(shouldSimulateFailure(id,'FAIL-1',1n,1,false),false);for(let n=1;n<=4;n++)assert.equal(shouldSimulateFailure(id,'fail-1',1n,n,true),true);assert.equal(shouldSimulateFailure(id,'OK',1000n,1,true),false);});
test('larger amount produces nondecreasing probability over the same sample population',()=>{let low=0,high=0;for(let i=0;i<1000;i++){low+=Number(shouldSimulateFailure(String(i),'OK',10000n,1,true));high+=Number(shouldSimulateFailure(String(i),'OK',100000n,1,true));}assert.ok(high>low);assert.ok(high>500&&high<800);});
test('only known technical errors are retryable',()=>{assert.equal(isTechnical(new SimulatedTechnicalError()),true);assert.equal(isTechnical({code:'P2034'}),true);assert.equal(isTechnical({meta:{code:'40P01'}}),true);assert.equal(isTechnical({code:'P2002'}),false);assert.equal(isTechnical(new Error('unexpected')),false);});
test('terminal status and hash invariants',()=>{assert.equal(isTerminal('SUCCEEDED'),true);assert.equal(isTerminal('FAILED'),true);assert.equal(isTerminal('QUEUED'),false);assert.equal(sha256('a').length,64);assert.notEqual(sha256('a'),sha256('b'));});
```

### `test/e2e.test.cjs`
```javascript
const {test,after}=require('node:test');const assert=require('node:assert/strict');const {randomUUID}=require('node:crypto');const {PrismaClient}=require('@prisma/client');const amqp=require('amqplib');
const db=new PrismaClient();const base=process.env.API_URL||'http://localhost:3000';const admin=process.env.ADMIN_TOKEN;const sleep=ms=>new Promise(r=>setTimeout(r,ms));
after(async()=>db.$disconnect());
async function request(path,{method='GET',token=admin,body,key}={}){const headers={Authorization:`Bearer ${token}`};if(body)headers['Content-Type']='application/json';if(key)headers['Idempotency-Key']=key;const response=await fetch(base+path,{method,headers,body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(20000)});return {status:response.status,data:await response.json()};}
async function create(balance=0){const r=await request('/v1/admin/users',{method:'POST',body:{name:'E2E-'+randomUUID()}});assert.equal(r.status,201);const u=r.data;if(balance){const c=await credit(u,balance,randomUUID());assert.equal(c.status,200);}return u;}
function credit(u,amount,key,reference='topup'){return request(`/v1/admin/users/${u.id}/credits`,{method:'POST',key,body:{amount,reference}});}
function submit(u,amount,key=randomUUID(),reference='invoice'){return request('/v1/payments',{method:'POST',token:u.token,key,body:{userId:u.id,amount,reference,description:'E2E payment'}});}
async function finished(u,id){for(let i=0;i<150;i++){const r=await request(`/v1/payments/${id}`,{token:u.token});assert.equal(r.status,200);if(['SUCCEEDED','FAILED'].includes(r.data.status))return r.data;await sleep(200);}throw Error('Payment never finished: '+id);}
async function reconcile(u){const user=await db.user.findUniqueOrThrow({where:{id:u.id}});const rows=await db.transaction.findMany({where:{userId:u.id}});const balance=rows.reduce((n,r)=>n+(r.type==='CREDIT'?r.amount:-r.amount),0n);assert.equal(user.balance,balance);assert.ok(balance>=0n);return {balance,rows};}
test('concurrent payments, idempotency, ledger, auth, reports and broker redelivery',{timeout:120000},async()=>{
  const u=await create(1000),other=await create();
  const key=randomUUID();const duplicates=await Promise.all(Array.from({length:12},()=>submit(u,100,key)));for(const r of duplicates)assert.equal(r.status,202);assert.equal(new Set(duplicates.map(r=>r.data.id)).size,1);const id=duplicates[0].data.id;
  assert.equal((await submit(u,101,key)).status,409);
  assert.equal((await request(`/v1/payments/${id}`,{token:other.token})).status,404);
  assert.equal((await request('/v1/admin/users',{token:u.token})).status,403);
  assert.equal((await submit(u,-1)).status,400);
  const creditKey=randomUUID();const credits=await Promise.all(Array.from({length:8},()=>credit(u,100,creditKey)));assert.ok(credits.every(r=>r.status===200));assert.equal(new Set(credits.map(r=>r.data.id)).size,1);assert.equal((await credit(u,101,creditKey)).status,409);
  const burst=await Promise.all(Array.from({length:20},()=>submit(u,100)));assert.ok(burst.every(r=>r.status===202));
  // Poll the database in batches to avoid using up the HTTP rate-limit budget.
  const ids=[id,...burst.map(r=>r.data.id)];let rows=[];for(let i=0;i<150;i++){rows=await db.paymentRequest.findMany({where:{id:{in:ids}}});if(rows.length===ids.length&&rows.every(p=>['SUCCEEDED','FAILED'].includes(p.status)))break;await sleep(200);}
  assert.equal(rows.filter(p=>p.status==='SUCCEEDED').length,11);assert.equal(rows.filter(p=>p.failureReason==='INSUFFICIENT_FUNDS').length,10);
  const success=rows.find(p=>p.status==='SUCCEEDED');const conn=await amqp.connect(process.env.AMQP_URL);try{const ch=await conn.createConfirmChannel();ch.sendToQueue('credit.payments.v1',Buffer.from(JSON.stringify({paymentId:success.id,attempt:success.attempt})),{persistent:true});await ch.waitForConfirms();await ch.close();}finally{await conn.close();}
  await sleep(1000);const result=await reconcile(u);assert.equal(result.balance,0n);assert.equal(result.rows.filter(r=>r.type==='DEBIT').length,11);assert.equal(await db.transaction.count({where:{paymentId:success.id}}),1);
  const status=await request(`/v1/payments/${success.id}`,{token:u.token});assert.deepEqual(status.data.events.map(e=>e.type),['CREATED','QUEUED','PROCESSING_STARTED','SUCCEEDED']);
  const usage=await request(`/v1/admin/users/${u.id}/usage`);assert.equal(usage.data[0].credits,'1100');assert.equal(usage.data[0].debits,'1100');
  const from=new Date(Date.now()-86400000).toISOString(),to=new Date(Date.now()+86400000).toISOString();const report=await request('/v1/admin/reports?'+new URLSearchParams({period:'day',from,to}));assert.equal(report.status,200);assert.ok(report.data.length>0);
});
test('forced technical failure rolls back every debit and exhausts retry budget',{timeout:60000,skip:process.env.SIMULATE_FAILURES!=='true'},async()=>{
  const u=await create(1000);const r=await submit(u,100,randomUUID(),'FAIL-test');assert.equal(r.status,202);const p=await finished(u,r.data.id);assert.equal(p.status,'FAILED');assert.equal(p.failureReason,'TECHNICAL_RETRIES_EXHAUSTED');assert.equal(p.attempt,4);assert.equal(p.events.filter(e=>e.type==='RETRY_TRIGGERED').length,3);assert.equal(p.events.filter(e=>e.type==='ATTEMPT_ERROR').length,4);assert.equal((await reconcile(u)).balance,1000n);assert.equal(await db.transaction.count({where:{paymentId:p.id}}),0);
});
```

### `test/recovery.cjs`
```javascript
// Run stage submit with workers stopped, then verify after workers restart.
const assert=require('node:assert/strict');const {PrismaClient}=require('@prisma/client');const {randomUUID}=require('node:crypto');
const db=new PrismaClient();const base=process.env.API_URL||'http://gateway:8080';const tag='recovery-'+(process.env.RECOVERY_TAG||'ci');
async function call(path,method='GET',body,key){const h={Authorization:`Bearer ${process.env.ADMIN_TOKEN}`};if(body)h['Content-Type']='application/json';if(key)h['Idempotency-Key']=key;const r=await fetch(base+path,{method,headers:h,body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(15000)});assert.ok(r.ok,`${r.status} ${path}`);return r.json();}
async function main(){if(process.argv[2]==='submit'){const u=await call('/v1/admin/users','POST',{name:tag});await call(`/v1/admin/users/${u.id}/credits`,'POST',{amount:200,reference:'recovery-credit'},randomUUID());const p=await call('/v1/payments','POST',{userId:u.id,amount:200,reference:tag,description:'Recovery test'},randomUUID());assert.equal(p.status,'QUEUED');const out=await db.outbox.findFirstOrThrow({where:{paymentId:p.id}});assert.equal(out.publishedAt,null);console.log('Durable unpublished job:',p.id);}
else if(process.argv[2]==='verify'){const p=await db.paymentRequest.findFirstOrThrow({where:{reference:tag},orderBy:{createdAt:'desc'}});let row;for(let i=0;i<150;i++){row=await db.paymentRequest.findUniqueOrThrow({where:{id:p.id}});if(row.status==='SUCCEEDED')break;await new Promise(r=>setTimeout(r,200));}assert.equal(row.status,'SUCCEEDED');assert.equal(await db.transaction.count({where:{paymentId:p.id}}),1);assert.equal((await db.user.findUniqueOrThrow({where:{id:p.userId}})).balance,0n);console.log('Recovered payment:',p.id);}
else throw Error('Expected submit or verify');}
main().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>db.$disconnect());
```

### `tsconfig.json`
```json
{"compilerOptions":{"target":"ES2022","module":"CommonJS","moduleResolution":"node","outDir":"dist","rootDir":"src","strict":true,"experimentalDecorators":true,"emitDecoratorMetadata":true,"esModuleInterop":true,"skipLibCheck":true,"forceConsistentCasingInFileNames":true},"include":["src/**/*.ts"]}
```
