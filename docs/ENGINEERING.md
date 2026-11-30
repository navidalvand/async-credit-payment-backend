# Engineering guide

This is the developer's map of the credit-payment service. Start with the [README](../README.md) for running it, and the [implementation and operations guide](../IMPLEMENTATION_COMPLETE.md) for the API contract, deployment, tests and security limitations.

## 1. Read the code in this order

| Feature | Entry points and responsibilities |
| --- | --- |
| HTTP composition | [`main.ts`](../src/main.ts), [`app.module.ts`](../src/app.module.ts): global HTTP options and feature imports. |
| Accounts | [`accounts.module.ts`](../src/accounts/accounts.module.ts), [`accounts.service.ts`](../src/accounts/accounts.service.ts): account provisioning, credit transactions, balance and ledger queries. Customer/admin controllers and DTOs live alongside the service. |
| Payments | [`payments.module.ts`](../src/payments/payments.module.ts), [`payments.service.ts`](../src/payments/payments.service.ts): submit and read payment requests. [`payment-processor.service.ts`](../src/payments/payment-processor.service.ts) executes debit and retry transactions in a separate worker-only module. |
| Payment policies | [`payment-policy.ts`](../src/payments/domain/payment-policy.ts), [`payment-persistence.ts`](../src/payments/payment-persistence.ts): deterministic policy and transaction-scoped event/outbox helpers. |
| Reports | [`reports.module.ts`](../src/reports/reports.module.ts), [`reports.service.ts`](../src/reports/reports.service.ts): UTC aggregates and account usage. |
| Auth | [`auth.module.ts`](../src/auth/auth.module.ts), [`auth.guard.ts`](../src/auth/guards/auth.guard.ts): global guard, bearer-token checks and shared rate limits. Decorators and ownership checks are in `auth/`. |
| Database / Redis | [`prisma.service.ts`](../src/database/prisma.service.ts), [`row-locks.ts`](../src/database/row-locks.ts), [`rate-limit.service.ts`](../src/redis/rate-limit.service.ts): transaction boundary, row locks and distributed counters. |
| Health / UI | [`health.controller.ts`](../src/health/health.controller.ts), [`admin-ui.controller.ts`](../src/admin/admin-ui.controller.ts): public probes and shell. |
| Worker composition | [`worker/main.ts`](../src/worker/main.ts), [`worker.module.ts`](../src/worker/worker.module.ts): process lifecycle, no HTTP guard or Redis dependency. |
| Worker services | [`payment-worker.service.ts`](../src/worker/payment-worker.service.ts): connection lifecycle; [`outbox-relay.service.ts`](../src/worker/outbox-relay.service.ts): confirmed publishing; [`payment-consumer.service.ts`](../src/worker/payment-consumer.service.ts): validation and durable processing; [`rabbitmq.transport.ts`](../src/worker/rabbitmq.transport.ts): broker protocol helpers. |

## 2. Boundaries and responsibilities

The API and worker share a codebase but run as separate processes. Controllers translate HTTP into application operations. The application layer owns transaction boundaries; it intentionally uses Prisma's transaction client directly. The domain module contains pure policies. Infrastructure adapters connect to PostgreSQL, Redis and RabbitMQ. This is a pragmatic layered MVP, not a fully ports-and-adapters architecture.

PostgreSQL is the source of truth. RabbitMQ delivers work at least once. Redis enforces shared request budgets across API instances. Neither broker state nor Redis is authoritative for account balances.

### Module dependency boundaries

```mermaid
flowchart TD
  App[AppModule] --> Auth[AuthModule]
  App --> Accounts[AccountsModule]
  App --> Payments[PaymentsModule]
  App --> Reports[ReportsModule]
  App --> Health[HealthModule]
  App --> UI[AdminUiModule]
  Reports --> Accounts
  Auth --> DB[DatabaseModule]
  Auth --> Redis[RedisModule]
  Accounts --> DB
  Payments --> DB
  Reports --> DB
  Health --> DB
  Health --> Redis
  Worker[WorkerModule] --> Processor[PaymentProcessingModule]
  Worker --> DB
  Processor --> DB
```

Each feature owns its controllers, DTOs and services. DatabaseModule and RedisModule export their singleton providers within a Nest application context; no feature redeclares them. AccountsModule exports AccountsService for reporting. The worker imports only the payment execution module and database, not AppModule, authentication or Redis. Services retain direct Prisma transaction access because splitting the unit of work across independently committing repositories would compromise financial integrity. Common utilities have no feature-module dependencies. HTTP paths and the initial database migration are unchanged.

## 3. Feature walkthrough

### Provisioning and authentication

`AccountsService.create()` creates an account with zero balance, generates a 32-byte random user token, stores its SHA-256 digest and returns the raw token once. `AuthGuard.canActivate()` checks the bearer format, compares the administrator digest in constant time or looks up a user by digest, checks route roles and applies rate limits. `Actor` passes the verified identity to controllers. Protected requests fail closed if Redis is unavailable. The static admin page is public, but its API calls are protected. The MVP has one admin token, not per-admin identity or revocation; production requires stronger identity management and TLS.

### Account credits

`AccountsService.credit()` locks the account before checking `(userId, creditKey)`. A matching replay returns the original ledger entry. A conflicting amount or reference returns HTTP 409. A conditional increment checks the configured maximum balance. The credit and its ledger entry commit in a single transaction. No debit or credit should bypass this transaction boundary.

### Payment acceptance

`PaymentsController.submit()` checks ownership, validates the idempotency key and delegates. `PaymentsService.submit()` checks the unique key and payload hash, verifies the account without an exclusive wallet lock, and inserts with PostgreSQL conflict arbitration via Prisma `createManyAndReturn` with `skipDuplicates`. Only the winning insert creates the CREATED event, outbox row and QUEUED event and sets the payment to QUEUED. A competing insert reads the committed winner in a fresh READ COMMITTED snapshot. HTTP 202 is a durable acceptance, not confirmation of payment success or broker publication. A replay returns the existing payment; a new key represents a new operation even if the invoice reference is the same.

### Outbox publication

`OutboxRelayService.relay()` takes one due unpublished row with `FOR UPDATE SKIP LOCKED`, which lets multiple relay replicas progress on different rows. `publish()` requires a broker confirmation and detects unroutable messages. The relay marks the row published only after confirmation. A crash or uncertain confirmation can cause duplicate publication. Do not replace this with an unprotected database write followed by a broker call.

### Debit and transaction history

`PaymentProcessorService.process()` locks the payment row, ignores terminal or stale-generation deliveries, records PROCESSING and attempts a conditional account decrement. The UPDATE requires `balance >= amount`; PostgreSQL checks this against the current row even under concurrent updates. On success, the ledger debit, status and event commit with the balance mutation. The unique `payment_id` constraint prevents a second ledger debit. On insufficient funds, a terminal FAILED state and event commit without debit. PENDING and PROCESSING are transactional states; other requests may not observe them before the transaction completes.

### Technical retry and error recovery

The worker validates the job before processing. A known transient database error or explicit simulated error rolls back the financial transaction. `recordFailure()` independently locks the payment, checks its generation and records the failed attempt. Retryable failures advance the generation and insert a new outbox row due after 1, 2 or 4 seconds. At most four attempts run. Exhaustion and unexpected errors are terminal; insufficient funds is never automatically retried. A client can submit a new payment after a top-up. If retry bookkeeping cannot commit, the worker NACKs and redelivers the original generation later.

### Failure simulation

`SIMULATE_FAILURES=true` enables deterministic test failures. A reference containing `FAIL` always fails if funds are sufficient. Otherwise a stable hash of payment ID and attempt determines a probability that rises with the amount, capped at 65%. Simulation runs after the tentative decrement, exercising rollback. Never enable it in production.

### Reports and administrative interface

Reports read the ledger rather than guessing from current balances. Aggregates use UTC periods and `[from, to)` boundaries, omit empty periods, and serialize sums as decimal strings. The admin interface provisions users, displays balances, credits accounts, shows transaction history and requests usage and aggregate reports. It renders untrusted values with `textContent` and keeps credentials out of persistent browser storage. Credit retry safety relies on reusing the same key and payload until a response is received.

## 4. Failure matrix

| Event | Expected behavior | Where to inspect |
| --- | --- | --- |
| Duplicate HTTP submission | One payment record, matching replay returns the same ID | `PaymentsService.submit`, unique key |
| Concurrent debits on one account | No negative balance; a losing request fails for insufficient funds | Conditional `UPDATE`, balance CHECK |
| API stops after database commit | Accepted intent survives in the outbox | `outbox` |
| Relay stops after broker confirmation | Row can be published again; consumer ignores duplicate effect | `OutboxRelayService.relay`, `PaymentProcessorService.process` |
| Worker stops before debit transaction commits | PostgreSQL rolls back; unacknowledged message can be delivered again | `PrismaService.atomic`, manual ACK |
| Worker stops after commit but before ACK | Redelivery sees terminal state and does nothing | `PaymentProcessorService.process` |
| Technical failure | Roll back, schedule next generation or mark terminal | `PaymentProcessorService.recordFailure` |
| Malformed message | Reject to invalid-job queue | `PaymentConsumerService.handle`, broker topology |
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

The modular revision adds source-level module/route checks and mocked-service tests; see the verification report for the checks actually executed. That is not equivalent to running PostgreSQL, RabbitMQ, Redis and the entire E2E suite. See [VERIFICATION.txt](../VERIFICATION.txt) and the GitHub Actions tab for evidence. Single-host Compose has single points of failure; true HA, sustained-load benchmarks, dependency audit and full runtime certification remain separate work.
