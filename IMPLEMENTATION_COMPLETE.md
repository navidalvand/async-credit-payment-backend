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
| Atomic debit, insufficient balance, simulation | `PaymentProcessorService.process`, conditional UPDATE and transaction, opt-in deterministic simulation |
| Payment state management | PENDING, QUEUED, PROCESSING, SUCCEEDED, FAILED; cancellation intentionally omitted (optional) |
| Debit transaction history | Unique payment-to-ledger relation; positive integer amount and DEBIT/CREDIT type |
| Significant event history | CREATED, QUEUED, PROCESSING_STARTED, SUCCEEDED, FAILED, ATTEMPT_ERROR, RETRY_TRIGGERED |
| Retry technical errors only | Four attempts total, 1/2/4-second delay, durable scheduling; no retry on insufficient funds |
| Minimal admin panel | `/admin` browser UI, account listing, credit, detail, transactions, usage and period aggregation |
| Required technologies | NestJS, Prisma, PostgreSQL, RabbitMQ and Redis |

## 2. Architecture and design decisions

A modular monolith with two independently deployed processes is sufficient for the assignment. `src/main.ts` bootstraps `AppModule`, which imports feature modules; `src/worker/main.ts` bootstraps `WorkerModule`, which imports the worker-only `PaymentProcessingModule` and runs the outbox relay and competing consumer. Both use the same database schema. The domain layer is framework-independent and contains payment policy, validation of internal jobs, retry classification and deterministic failure simulation. Application services orchestrate transactions; infrastructure contains Prisma, Redis and broker connections. HTTP controllers handle authorization and validation, not payment mutation logic. This is pragmatic Clean Architecture: application services use Prisma's unit-of-work API directly rather than pretending that a generic repository can hide financial transaction semantics. To make the application layer completely framework/ORM independent in a larger project, extract transaction-aware ports and adapter implementations; do not introduce separate transactions for each repository call.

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
2. Check the existing idempotency key and account. Use conflict-safe insertion on the unique key rather than locking the account; only the winning transaction persists the payment's audit events and outbox.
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

See [the engineering guide](docs/ENGINEERING.md) and the live source index in section 9. The Git repository is the authoritative codebase.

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

## 9. Live repository source index

The repository files are the authoritative implementation. The former inline source snapshot is preserved in the initial commit (`409b8ca`); this guide links to the current source so documentation cannot drift from a duplicated listing. See the [engineering guide](docs/ENGINEERING.md) for a feature-by-feature walkthrough.

- [`.dockerignore`](.dockerignore)
- [`.editorconfig`](.editorconfig)
- [`.env.example`](.env.example)
- [`.github/workflows/ci.yml`](.github/workflows/ci.yml)
- [`.gitignore`](.gitignore)
- [`Dockerfile`](Dockerfile)
- [`compose.yaml`](compose.yaml)
- [`docs/ENGINEERING.md`](docs/ENGINEERING.md)
- [`docs/QUALITY.md`](docs/QUALITY.md)
- [`nginx.conf`](nginx.conf)
- [`package.json`](package.json)
- [`prisma/migrations/20261130000000_init/migration.sql`](prisma/migrations/20261130000000_init/migration.sql)
- [`prisma/migrations/migration_lock.toml`](prisma/migrations/migration_lock.toml)
- [`prisma/reconcile.sql`](prisma/reconcile.sql)
- [`prisma/schema.prisma`](prisma/schema.prisma)
- [`public/admin.html`](public/admin.html)
- [`public/admin.js`](public/admin.js)
- [`src/accounts/accounts.controller.ts`](src/accounts/accounts.controller.ts)
- [`src/accounts/accounts.module.ts`](src/accounts/accounts.module.ts)
- [`src/accounts/accounts.service.ts`](src/accounts/accounts.service.ts)
- [`src/accounts/admin-accounts.controller.ts`](src/accounts/admin-accounts.controller.ts)
- [`src/accounts/dto/create-account.dto.ts`](src/accounts/dto/create-account.dto.ts)
- [`src/accounts/dto/credit-account.dto.ts`](src/accounts/dto/credit-account.dto.ts)
- [`src/admin/admin-ui.controller.ts`](src/admin/admin-ui.controller.ts)
- [`src/admin/admin-ui.module.ts`](src/admin/admin-ui.module.ts)
- [`src/app.module.ts`](src/app.module.ts)
- [`src/auth/auth.module.ts`](src/auth/auth.module.ts)
- [`src/auth/decorators/access.decorator.ts`](src/auth/decorators/access.decorator.ts)
- [`src/auth/decorators/actor.decorator.ts`](src/auth/decorators/actor.decorator.ts)
- [`src/auth/guards/auth.guard.ts`](src/auth/guards/auth.guard.ts)
- [`src/auth/interfaces/authenticated-request.interface.ts`](src/auth/interfaces/authenticated-request.interface.ts)
- [`src/auth/utils/ownership.util.ts`](src/auth/utils/ownership.util.ts)
- [`src/common/constants/money.constants.ts`](src/common/constants/money.constants.ts)
- [`src/common/dto/pagination.dto.ts`](src/common/dto/pagination.dto.ts)
- [`src/common/utils/hash.util.ts`](src/common/utils/hash.util.ts)
- [`src/common/utils/idempotency-key.util.ts`](src/common/utils/idempotency-key.util.ts)
- [`src/config/environment.ts`](src/config/environment.ts)
- [`src/database/database.module.ts`](src/database/database.module.ts)
- [`src/database/prisma.service.ts`](src/database/prisma.service.ts)
- [`src/database/row-locks.ts`](src/database/row-locks.ts)
- [`src/health/health.controller.ts`](src/health/health.controller.ts)
- [`src/health/health.module.ts`](src/health/health.module.ts)
- [`src/main.ts`](src/main.ts)
- [`src/payments/domain/payment-policy.ts`](src/payments/domain/payment-policy.ts)
- [`src/payments/dto/create-payment.dto.ts`](src/payments/dto/create-payment.dto.ts)
- [`src/payments/interfaces/payment-submission.interface.ts`](src/payments/interfaces/payment-submission.interface.ts)
- [`src/payments/payment-persistence.ts`](src/payments/payment-persistence.ts)
- [`src/payments/payment-processing.module.ts`](src/payments/payment-processing.module.ts)
- [`src/payments/payment-processor.service.ts`](src/payments/payment-processor.service.ts)
- [`src/payments/payments.controller.ts`](src/payments/payments.controller.ts)
- [`src/payments/payments.module.ts`](src/payments/payments.module.ts)
- [`src/payments/payments.service.ts`](src/payments/payments.service.ts)
- [`src/redis/rate-limit.service.ts`](src/redis/rate-limit.service.ts)
- [`src/redis/redis.module.ts`](src/redis/redis.module.ts)
- [`src/reports/dto/report-query.dto.ts`](src/reports/dto/report-query.dto.ts)
- [`src/reports/reports.controller.ts`](src/reports/reports.controller.ts)
- [`src/reports/reports.module.ts`](src/reports/reports.module.ts)
- [`src/reports/reports.service.ts`](src/reports/reports.service.ts)
- [`src/worker/main.ts`](src/worker/main.ts)
- [`src/worker/outbox-relay.service.ts`](src/worker/outbox-relay.service.ts)
- [`src/worker/payment-consumer.service.ts`](src/worker/payment-consumer.service.ts)
- [`src/worker/payment-worker.service.ts`](src/worker/payment-worker.service.ts)
- [`src/worker/rabbitmq.transport.ts`](src/worker/rabbitmq.transport.ts)
- [`src/worker/worker.module.ts`](src/worker/worker.module.ts)
- [`test/architecture.test.cjs`](test/architecture.test.cjs)
- [`test/services.test.cjs`](test/services.test.cjs)
- [`test/domain.test.cjs`](test/domain.test.cjs)
- [`test/e2e.test.cjs`](test/e2e.test.cjs)
- [`test/recovery.cjs`](test/recovery.cjs)
- [`tsconfig.json`](tsconfig.json)

## Current verification and code walkthrough

See [the source reading guide](docs/CODE_GUIDE.md), [strict testing strategy](docs/TESTING.md) and [verification history](VERIFICATION.txt) for subsequent measured CI results. Earlier local limitations in this document describe the original implementation environment, not the current CI capability.
