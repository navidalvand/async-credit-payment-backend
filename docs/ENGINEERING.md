# Engineering guide

This is the developer's map of the credit-payment service. Start with the [README](../README.md) for running it, and the [implementation and operations guide](../IMPLEMENTATION_COMPLETE.md) for the API contract, deployment, tests and security limitations.

## 1. Read the code in this order

| File | What to understand |
| --- | --- |
| [`src/api.ts`](../src/api.ts) | HTTP composition root, global guard, request validation, JSON serialization and shutdown. |
| [`src/http/dto.ts`](../src/http/dto.ts) | Input contracts, bounded amounts and pagination. |
| [`src/http/auth.ts`](../src/http/auth.ts) | Bearer-token authentication, role metadata, authenticated identity and rate limiting. |
| [`src/http/controllers.ts`](../src/http/controllers.ts) | Thin HTTP adapters: ownership, route semantics and service delegation. |
| [`src/application/accounts.ts`](../src/application/accounts.ts) | Provisioning, safe balance projection, atomic idempotent credits and ledger queries. |
| [`src/application/payments.ts`](../src/application/payments.ts) | Acceptance, durable queue intent, atomic debit and retry bookkeeping. |
| [`src/domain/payment.ts`](../src/domain/payment.ts) | Money bounds, job validation, deterministic failure simulation and retry classification. |
| [`src/infrastructure/database.ts`](../src/infrastructure/database.ts) | Prisma unit of work and row-level locks. |
| [`src/infrastructure/redis.ts`](../src/infrastructure/redis.ts) | Atomic distributed fixed-window request limits; no financial state. |
| [`src/infrastructure/config.ts`](../src/infrastructure/config.ts) | Required environment variables and admin token validation. |
| [`src/worker.ts`](../src/worker.ts) | Worker composition root and process-signal handling. |
| [`src/worker/broker.ts`](../src/worker/broker.ts) | Queue topology, persistent mandatory messages and publisher confirmations. |
| [`src/worker/runner.ts`](../src/worker/runner.ts) | Outbox polling, competing consumers, acknowledgements, retry handoff and graceful reconnect. |
| [`src/application/reports.ts`](../src/application/reports.ts) | UTC reports and lifetime account usage from committed ledger entries. |
| [`prisma/schema.prisma`](../prisma/schema.prisma) | Entity relationships, uniqueness and indexes. |
| [`prisma/migrations/20261130000000_init/migration.sql`](../prisma/migrations/20261130000000_init/migration.sql) | Authoritative SQL constraints. Do not edit an applied migration. |
| [`prisma/reconcile.sql`](../prisma/reconcile.sql) | Independent checks for ledger, payment and outbox consistency. |
| [`public/admin.html`](../public/admin.html), [`public/admin.js`](../public/admin.js) | Same-origin administrative interface, no separate frontend build. |

## 2. Boundaries and responsibilities

The API and worker share a codebase but run as separate processes. Controllers translate HTTP into application operations. The application layer owns transaction boundaries; it intentionally uses Prisma's transaction client directly. The domain module contains pure policies. Infrastructure adapters connect to PostgreSQL, Redis and RabbitMQ. This is a pragmatic layered MVP, not a fully ports-and-adapters architecture.

PostgreSQL is the source of truth. RabbitMQ delivers work at least once. Redis enforces shared request budgets across API instances. Neither broker state nor Redis is authoritative for account balances.

## 3. Feature walkthrough

### Provisioning and authentication

`Accounts.create()` creates an account with zero balance, generates a 32-byte random user token, stores its SHA-256 digest and returns the raw token once. `AuthGuard.canActivate()` checks the bearer format, compares the administrator digest in constant time or looks up a user by digest, checks route roles and applies rate limits. `Actor` passes the verified identity to controllers. Protected requests fail closed if Redis is unavailable. The static admin page is public, but its API calls are protected. The MVP has one admin token, not per-admin identity or revocation; production requires stronger identity management and TLS.

### Account credits

`Accounts.credit()` locks the account before checking `(userId, creditKey)`. A matching replay returns the original ledger entry. A conflicting amount or reference returns HTTP 409. A conditional increment checks the configured maximum balance. The credit and its ledger entry commit in a single transaction. No debit or credit should bypass this transaction boundary.

### Payment acceptance

`PaymentController.submit()` checks ownership, validates the idempotency key and delegates. `Payments.submit()` locks the account, checks the unique key and payload hash, creates the payment and CREATED event, inserts the outbox row and QUEUED event, and sets the payment to QUEUED. HTTP 202 is a durable acceptance, not confirmation of payment success or broker publication. A replay returns the existing payment; a new key represents a new operation even if the invoice reference is the same.

### Outbox publication

`Runner.relay()` takes one due unpublished row with `FOR UPDATE SKIP LOCKED`, which lets multiple relay replicas progress on different rows. `publish()` requires a broker confirmation and detects unroutable messages. The relay marks the row published only after confirmation. A crash or uncertain confirmation can cause duplicate publication. Do not replace this with an unprotected database write followed by a broker call.

### Debit and transaction history

`Payments.process()` locks the payment row, ignores terminal or stale-generation deliveries, records PROCESSING and attempts a conditional account decrement. The UPDATE requires `balance >= amount`; PostgreSQL checks this against the current row even under concurrent updates. On success, the ledger debit, status and event commit with the balance mutation. The unique `payment_id` constraint prevents a second ledger debit. On insufficient funds, a terminal FAILED state and event commit without debit. PENDING and PROCESSING are transactional states; other requests may not observe them before the transaction completes.

### Technical retry and error recovery

The worker validates the job before processing. A known transient database error or explicit simulated error rolls back the financial transaction. `recordFailure()` independently locks the payment, checks its generation and records the failed attempt. Retryable failures advance the generation and insert a new outbox row due after 1, 2 or 4 seconds. At most four attempts run. Exhaustion and unexpected errors are terminal; insufficient funds is never automatically retried. A client can submit a new payment after a top-up. If retry bookkeeping cannot commit, the worker NACKs and redelivers the original generation later.

### Failure simulation

`SIMULATE_FAILURES=true` enables deterministic test failures. A reference containing `FAIL` always fails if funds are sufficient. Otherwise a stable hash of payment ID and attempt determines a probability that rises with the amount, capped at 65%. Simulation runs after the tentative decrement, exercising rollback. Never enable it in production.

### Reports and administrative interface

Reports read the ledger rather than guessing from current balances. Aggregates use UTC periods and `[from, to)` boundaries, omit empty periods, and serialize sums as decimal strings. The admin interface provisions users, displays balances, credits accounts, shows transaction history and requests usage and aggregate reports. It renders untrusted values with `textContent` and keeps credentials out of persistent browser storage. Credit retry safety relies on reusing the same key and payload until a response is received.

## 4. Failure matrix

| Event | Expected behavior | Where to inspect |
| --- | --- | --- |
| Duplicate HTTP submission | One payment record, matching replay returns the same ID | `Payments.submit`, unique key |
| Concurrent debits on one account | No negative balance; a losing request fails for insufficient funds | Conditional `UPDATE`, balance CHECK |
| API stops after database commit | Accepted intent survives in the outbox | `outbox` |
| Relay stops after broker confirmation | Row can be published again; consumer ignores duplicate effect | `Runner.relay`, `Payments.process` |
| Worker stops before debit transaction commits | PostgreSQL rolls back; unacknowledged message can be delivered again | `Database.atomic`, manual ACK |
| Worker stops after commit but before ACK | Redelivery sees terminal state and does nothing | `Payments.process` |
| Technical failure | Roll back, schedule next generation or mark terminal | `Payments.recordFailure` |
| Malformed message | Reject to invalid-job queue | `Runner.handle`, broker topology |
| Redis outage | Protected HTTP requests fail closed | `AuthGuard`, readiness |

## 5. Safe maintenance rules

- Preserve the database transaction that couples every balance mutation to its ledger row.
- Preserve the payment lock and generation check before processing or recording a failure.
- Do not ACK before the financial result or retry bookkeeping is durable.
- Keep raw SQL parameterized; never concatenate user-provided SQL.
- Keep monetary values integral. Convert BigInt responses to decimal strings, not JavaScript floating-point totals.
- Add new migrations instead of modifying the initial migration; Prisma tracks checksums.
- Do not introduce a Redis lock as a substitute for PostgreSQL atomicity.
- Do not log bearer tokens or database connection URLs; use the test environment for failure injection.
- Keep code comments focused on invariants, trade-offs and failure behavior rather than repeating syntax.

## 6. Verification and deployment map

`Dockerfile` builds one image for API, worker, migration and tests. `compose.yaml` defines separate processes, private dependencies, persistent volumes and health gates. `nginx.conf` uses Docker DNS to discover replicas and limits ingress. `.github/workflows/ci.yml` runs scaled integration and recovery checks. `test/domain.test.cjs` exercises pure policies, `test/e2e.test.cjs` tests real dependencies and contention, and `test/recovery.cjs` verifies unpublished jobs survive worker downtime.

The local readability revision checks syntax, parsed structure equivalence and unit tests. That is not equivalent to running PostgreSQL, RabbitMQ, Redis and the entire E2E suite. See [VERIFICATION.txt](../VERIFICATION.txt) and the GitHub Actions tab for evidence. Single-host Compose has single points of failure; true HA, sustained-load benchmarks, dependency audit and full runtime certification remain separate work.
