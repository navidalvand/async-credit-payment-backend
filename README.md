# Asynchronous Credit Payment Backend

A NestJS backend for internal user credit balances and asynchronous payments, with PostgreSQL, Prisma, RabbitMQ and Redis. Built as an independently scalable API and worker pair, with a small administrative dashboard.

## What it does

- Provision accounts and apply idempotent credits.
- Accept payment requests asynchronously and expose their status and audit history.
- Prevent overspending and duplicate debits using PostgreSQL transactions, row locks and database constraints.
- Deliver work reliably with a transactional outbox, RabbitMQ publisher confirms and manual acknowledgements.
- Retry known technical failures with bounded exponential backoff; fail business errors without automatic retry.
- Show balances, transaction history, usage and UTC daily/monthly/yearly reports in the admin panel.

## Architecture

```mermaid
flowchart LR
  C[Client / Admin] --> N[NGINX]
  N --> A[NestJS API replicas]
  A --> R[(Redis rate limit)]
  A --> P[(PostgreSQL)]
  P --> O[Outbox relay]
  O --> Q[RabbitMQ]
  Q --> W[Worker replicas]
  W --> P
```

PostgreSQL is the financial source of truth. RabbitMQ provides at-least-once delivery; the consumer is idempotent. Redis handles distributed rate limits, not payment correctness. Read [the engineering guide](docs/ENGINEERING.md) for the transaction boundaries and failure matrix.

## Quick start

Requires Docker Engine/Desktop with Compose v2 and network access to package and image registries. Run from the repository root.

```bash
# Generate local, URL-safe development credentials. Do not commit .env.
python3 - <<'PYTHON'
import secrets
with open('.env', 'w') as f:
    for key in ['POSTGRES_PASSWORD', 'RABBITMQ_PASSWORD', 'REDIS_PASSWORD', 'ADMIN_TOKEN']:
        f.write(f'{key}={secrets.token_hex(32)}\n')
    f.write('SIMULATE_FAILURES=false\n')
PYTHON

docker compose config --quiet
docker compose up -d --build postgres rabbitmq redis migrate api worker gateway
docker compose ps -a
curl -fsS http://localhost:3000/health/ready
```

Open <http://localhost:3000/admin> and enter `ADMIN_TOKEN` from your local `.env`. Provision an account, credit it, then use the returned user token to submit a payment through the API. The detailed guide includes a complete curl example.

| Endpoint | Purpose |
| --- | --- |
| `GET /health/live` | Process liveness |
| `GET /health/ready` | PostgreSQL and Redis readiness |
| `GET /admin` | Administrative UI shell |
| `POST /v1/admin/users` | Provision account (admin) |
| `POST /v1/admin/users/:id/credits` | Credit account (admin; idempotency key) |
| `POST /v1/payments` | Submit payment (own account or admin; idempotency key) |
| `GET /v1/payments/:id` | Status, events and transaction |
| `GET /v1/users/:id/balance` | Current balance |

All `/v1` routes require a bearer token. Amounts are positive integer minor units, not decimal currency values. JSON responses serialize BigInts as strings. See the [full API contract](IMPLEMENTATION_COMPLETE.md#41-api-contract).

## Repository structure

```text
src/
  main.ts                 HTTP bootstrap
  app.module.ts           HTTP feature-module composition
  accounts/               Account module, services, controllers and DTOs
  payments/               Submission, status, worker-only processor, payment policies
  reports/                Admin reporting module, controller, service and DTO
  auth/                   Global guard, role/actor decorators and identity
  health/                 Public health probes
  admin/                  Static admin UI controller and module
  database/               Shared Prisma service and row locks
  redis/                  Distributed rate-limit service
  config/                 Environment validation
  common/                 Shared constants, DTOs and utilities
  worker/                 Worker bootstrap/module, relay, consumer and transport
prisma/                   Schema, migrations and reconciliation
public/                   Same-origin admin UI
test/                    Architecture, unit, integration and recovery checks
docs/                    Engineering documentation
.github/workflows/        CI verification
```

## Test and scale

Use a disposable local environment for tests. The suite targets real infrastructure, including concurrent submissions and broker redelivery.

```bash
SIMULATE_FAILURES=true docker compose up -d --build --scale api=2 --scale worker=3 postgres rabbitmq redis migrate api worker gateway
SIMULATE_FAILURES=true docker compose --profile test run --rm test
```

The API starts at `dist/main.js`; the independent worker starts at `dist/worker/main.js`. `npm run test:architecture` verifies the module graph and HTTP route contract from source. `npm test` runs compiled domain and mocked-service tests. The Docker build executes the architecture checks, and CI runs the unit and live integration suites.

The [implementation guide](IMPLEMENTATION_COMPLETE.md#5-automated-tests-and-verification) includes worker recovery and reconciliation commands. Never run destructive cleanup against production volumes.

## Documentation

- [Engineering guide](docs/ENGINEERING.md): reading order, feature walkthrough, invariants, failure matrix and maintenance rules.
- [Implementation and operations guide](IMPLEMENTATION_COMPLETE.md): full API contract, example requests, deployment, security, testing and scaling.
- [Quality review](docs/QUALITY.md): architecture evaluation, residual risks and acceptance gates.
- [Verification results](VERIFICATION.txt): actual checks performed and what remains unverified.
- [GitHub Actions](https://github.com/navidalvand/async-credit-payment-backend/actions): CI runs, if available.

## Current limitations

This is a production-oriented MVP, not a certified payment processor. The verification report records both local checks and real GitHub Actions results. Build, live integration, browser testing, recovery and pressure tests have passed on the repair commit; the cross-replica rate-limit discovery test needed a further correction. See the latest Actions run before claiming full certification. The Compose deployment scales API/worker processes but still has single PostgreSQL, RabbitMQ, Redis and ingress instances. Generate and commit a lockfile, audit dependencies, run CI and harden identity, TLS, backups and infrastructure before production use.

## Verification and pressure testing

See [strict acceptance strategy and quality gates](docs/TESTING.md). The Quality gates workflow runs unit, real integration, failure recovery, full backend coverage and isolated pressure tests against every HTTP route. Test execution results must come from the workflow artifacts; configured thresholds are not measured performance.

## Developer reading guide

[Source code reading guide](docs/CODE_GUIDE.md) explains the entry points, module responsibilities, transaction boundaries, broker lifecycle, UI and testing conventions.
