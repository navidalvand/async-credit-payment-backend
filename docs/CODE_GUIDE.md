# Source code reading guide

This guide is for a developer reviewing the project for the first time. Read the source in the following order; comments near the implementation explain non-obvious decisions rather than restating language syntax.

## 1. Composition roots

| File | Responsibility |
| --- | --- |
| [src/main.ts](../src/main.ts) | HTTP bootstrap, request body limits, validation, security headers, integer serialization and shutdown. |
| [src/app.module.ts](../src/app.module.ts) | Compose HTTP feature modules; no worker providers. |
| [src/worker/main.ts](../src/worker/main.ts) | Start a standalone application context and stop safely on signals. |
| [src/worker/worker.module.ts](../src/worker/worker.module.ts) | Compose the relay, consumer and processor without an HTTP listener or Redis dependency. |

Nest modules declare providers, controllers, imports and exports. Controllers validate transport inputs and pass them to services. Services own transaction boundaries and business rules. DTOs define public request shapes; interfaces describe internal contracts. Domain functions are independent of Nest and database clients.

## 2. Feature walkthrough

### Account lifecycle

Start with [AccountsModule](../src/accounts/accounts.module.ts), then [AccountsController](../src/accounts/accounts.controller.ts), [AdminAccountsController](../src/accounts/admin-accounts.controller.ts), and [AccountsService](../src/accounts/accounts.service.ts). Account creation returns a random token once and stores its digest. Account lookup uses a public projection. Top-ups are idempotent and serialized against other wallet mutations. The conditional increment checks the ceiling; the credit ledger entry commits with the balance.

### Authentication and authorization

[AuthGuard](../src/auth/guards/auth.guard.ts) authenticates a bearer token, applies route metadata, enforces role permissions and checks the Redis budget. [Access](../src/auth/decorators/access.decorator.ts) and [Actor](../src/auth/decorators/actor.decorator.ts) communicate the route policy and verified identity. [Ownership](../src/auth/utils/ownership.util.ts) restricts customer resources to their owners. [RateLimitService](../src/redis/rate-limit.service.ts) increments counters and establishes expiry atomically using Redis Lua. Redis failure denies protected requests rather than bypassing limits.

### Payment submission

Read [PaymentsController](../src/payments/payments.controller.ts) and [PaymentsService](../src/payments/payments.service.ts). The controller requires a valid idempotency key and enforces ownership. The service hashes the ordered payload, looks up an existing submission, and validates the account. A unique database key arbitrates concurrent insertions. The winning transaction inserts the payment, two events and the outbox record before returning HTTP 202. Losing transactions return the committed winner if the payload matches. Different payloads using the same key receive HTTP 409.

The submission path must not lock the wallet exclusively: queuing intent is not a debit. The foreign key, unique key and transaction enforce the required invariants. This was changed after the first pressure run identified severe contention.

### Durable publication

[OutboxRelayService](../src/worker/outbox-relay.service.ts) claims one due row with SKIP LOCKED. [RabbitMQ transport](../src/worker/rabbitmq.transport.ts) publishes a persistent message and waits for confirmation. The relay updates the published timestamp in the same claim transaction. An ambiguous confirmation can cause a repeat publication, which is safe because the processor is idempotent.

### Payment execution

[PaymentConsumerService](../src/worker/payment-consumer.service.ts) rejects malformed messages, invokes [PaymentProcessorService](../src/payments/payment-processor.service.ts), and records failures after a rollback. The processor locks one payment, validates its generation and terminal state, then conditionally decrements the wallet. Ledger entry, terminal state and audit event commit atomically. [Payment persistence helpers](../src/payments/payment-persistence.ts) never open independent transactions.

[Payment policy](../src/payments/domain/payment-policy.ts) defines the four-attempt budget, deterministic optional simulation and classification of technical failures. A retry advances the attempt and stores a due time in the outbox. Redeliveries of a stale generation are no-ops. [PaymentWorkerService](../src/worker/payment-worker.service.ts) manages reconnect, prefetch, ACK/NACK, polling and graceful shutdown. The worker acknowledges only after processing or failure bookkeeping commits.

### Reporting and administrative UI

[ReportsService](../src/reports/reports.service.ts) aggregates the immutable ledger using parameterized SQL. [ReportsController](../src/reports/reports.controller.ts) validates the requested period and UTC interval. [AdminUiController](../src/admin/admin-ui.controller.ts) serves the public static shell, while privileged requests still go through the auth guard. [admin.js](../public/admin.js) renders untrusted values as text, keeps tokens out of browser storage and preserves recharge keys on request failure.

### Database and runtime configuration

[PrismaService](../src/database/prisma.service.ts) defines bounded READ COMMITTED transactions. [Row locks](../src/database/row-locks.ts) serialize payment execution and wallet mutations; wallet locks are compatible with foreign-key key-share checks. [Schema](../prisma/schema.prisma) defines relations, constraints and indexes. [Reconciliation](../prisma/reconcile.sql) provides independent accounting checks. Applied migration files are immutable. [Environment](../src/config/environment.ts) validates required settings. [HealthController](../src/health/health.controller.ts) distinguishes liveness from database/Redis readiness; RabbitMQ downtime does not make durable HTTP acceptance unavailable.

## 3. Invariants to preserve

- A successful payment has exactly one matching debit; a failed payment has none.
- Wallet balances never become negative and equal committed credits minus committed debits.
- A successful HTTP 202 means the payment and outbox intent committed, not that funds were deducted.
- Identical idempotency replays return the original record; different payloads conflict.
- Retry scheduling, attempt number and corresponding audit events commit together.
- Broker acknowledgements follow durable outcomes; duplicate delivery is expected.
- Monetary arithmetic uses integer minor units and JSON decimal strings.

Do not replace database invariants with an in-memory lock, Redis lock or assumptions about single delivery.

## 4. Reading and running tests

Read [TESTING.md](TESTING.md) for the acceptance matrix, test scopes and exact commands. Architecture tests protect module and route contracts. Domain and service tests check deterministic rules and transaction orchestration. Acceptance and integration tests use actual infrastructure. Browser tests exercise the real UI. Recovery tests require intentional service outages. Pressure tests require an isolated disposable stack; their thresholds are not production SLA guarantees.

## 5. Style and maintenance

Use descriptive feature-based names, small controllers, explicit transaction boundaries and the repository's two-space editor settings. Prefer a short comment explaining why a lock, retry or validation rule exists over comments narrating each assignment. Keep examples and documentation linked to live source. Update tests when behavior changes; never weaken a financial assertion to get a green workflow.
