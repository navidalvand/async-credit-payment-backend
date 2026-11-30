# Modular refactor: quality and verification review

Baseline: `9c952a5860853d5eeea76dfe8cb704fdae1ef5b6` (remote `main`). This refactor is structural, not a feature expansion. The existing HTTP contract, database schema, SQL migration and financial semantics are intentionally retained. The API and worker have separate composition roots and no implicit global infrastructure modules.

## Review findings

| Area | Assessment | Evidence / remaining risk |
| --- | --- | --- |
| Feature cohesion | Improved | Accounts, payments, reports, auth, health and static admin have explicit modules. Payment submission and processing are separate providers. |
| Dependency injection | Improved | Database and Redis providers are exported by their own modules, declared once per application context. Static checks verify imports, exports and constructor dependencies; actual Nest bootstrap still needs the integration run. |
| Worker responsibilities | Improved | Connection/session lifecycle, outbox relay, delivery handling and RabbitMQ transport are separate. The worker does not import HTTP controllers, guards or Redis. |
| Naming and ownership | Improved | Kebab-case filenames with `.module.ts`, `.service.ts`, `.controller.ts`, `.dto.ts`, `.guard.ts`, `.decorator.ts` and `.interface.ts`; shared utilities are small and feature-independent. |
| Financial correctness | Design preserved | Conditional debit, row locks, unique constraints, transaction-scoped ledger/events and generation checks remain. Source comparison and mocked tests pass; real database concurrency remains unverified. |
| Clean Architecture / SOLID | Pragmatic | Services are narrower and injected explicitly; Prisma remains a direct dependency of transaction-aware services. The MVP does not pretend to be ORM-independent. |
| Runtime readiness | Unverified | npm registry DNS fails in the authoring environment and Docker is unavailable. Actual dependency installation, type checking, Nest startup, migrations and broker/Redis behavior require CI or a networked machine. |
| Scalability | Designed, not benchmarked | Independent API/worker replicas and `SKIP LOCKED` outbox claims. One-row relay transactions hold a DB lock during publisher confirmation; measure throughput before tuning batch size or connection pools. |
| Availability | Application-level only | Restartable processes, persisted outbox and manual acknowledgements. Single-host dependencies are still single points of failure. |
| Security | MVP baseline | Hashed bearer credentials, scoped authorization, input validation, Redis rate limiting. Production identity rotation, TLS, dependency audit and privileged-action audit remain required. |
| Reproducibility | Incomplete | Exact direct dependency versions exist; no lockfile. Generate and commit a lockfile once registry access is available. |

## Acceptance gates

1. `npm install` (or `npm ci` after creating a reviewed lockfile); `npm run test:architecture`; `npm run build`; `npm test`.
2. Start the Docker Compose stack with two API and three worker replicas; execute the E2E and recovery tests through the existing GitHub Actions workflow.
3. Confirm ledger reconciliation, duplicate delivery, retry exhaustion and overspending behavior against real PostgreSQL and RabbitMQ.
4. Review dependency vulnerabilities and measure load under 100, 500 and 1,000 concurrent requests before claiming production throughput. Verify backups, recovery, monitoring and replicated infrastructure separately.

The repository is suitable for technical review. A passing integration run is required before claiming a completed, verified runtime.

> The table above describes the historical modular refactor baseline. Later measured CI evidence follows.

## Observed CI results (2026-11-30)

[Run 46438385149](https://github.com/navidalvand/async-credit-payment-backend/actions/runs/46438385149), commit d97ecce, passed the pressure job and the full coverage gate. The verification job failed only at the cross-replica throttling test because Docker DNS returned fewer than two addresses. The corrected test uses IPs obtained directly from the running Compose containers; thresholds and production rate budgets are unchanged.

- Architecture: 5/5; units: 24/24; live integration: 5/5.
- Browser, worker/broker recovery, Redis and PostgreSQL restart checks passed.
- Whole backend: lines and statements 98.61%, branches 98.15%, functions 97.91%.
- Pressure: all 22,000 requests completed with expected statuses, all accounting invariants passed.
- Mixed 2,000-call wave: 837 requests/s, p95 1,980.62 ms.
- Hot-wallet 2,000-call wave: 2,000 accepted, p95 4,752.42 ms, exactly 1,000 successful and 1,000 insufficient-funds outcomes.
- Same-key payment and recharge storms: no unexpected HTTP responses or duplicate ledger effects.

These are results from one CI environment and one specific commit. They do not establish sustained production throughput or multi-host HA. The subsequent readability and replica-discovery revision needs its own successful run.
