# Strict verification and performance acceptance

This is an executable acceptance plan, not a claim that the tests have passed. All tests are for a disposable database and synthetic accounts. Never point the pressure harness at production.

## Acceptance matrix

| Assignment criterion | Executable evidence |
| --- | --- |
| Per-user balance, provisioning, recharge | acceptance.test.cjs, e2e.test.cjs, unit service tests |
| Payment request + userId/amount/reference/description | acceptance.test.cjs (positive, validation, ownership), services.test.cjs |
| Durable asynchronous acceptance | services.test.cjs, recovery.cjs (worker and broker outages) |
| Atomic debit and insufficient funds | e2e.test.cjs, load.cjs hot-wallet scenario, reconciliation |
| Amount-dependent and FAIL-reference simulation | domain.test.cjs, e2e.test.cjs forced failure |
| PENDING/QUEUED/PROCESSING/SUCCEEDED/FAILED | service and event assertions; intermediate states are transactional, not externally observable |
| Transaction ledger | acceptance.test.cjs, e2e.test.cjs, independent reconciliation |
| Event history | acceptance.test.cjs, retry/rollback assertions in e2e.test.cjs |
| Technical-only retries, bounded backoff | domain.test.cjs, services.test.cjs, e2e.test.cjs |
| Duplicate request/message protection | e2e.test.cjs, load.cjs same-key storms |
| Daily/monthly/yearly reporting, users, detail, history, usage | acceptance.test.cjs, load.cjs |
| Admin panel | HTTP shell/script, admin data API checks and Chromium browser workflow (admin.spec.cjs) |
| Security/authorization | acceptance.test.cjs, faults.cjs Redis fail-closed and production throttling |
| Invalid broker input | acceptance.test.cjs dead-letter assertion |
| Scaled deployment | CI runs 2 API and 3 worker replicas with real PostgreSQL, Redis and RabbitMQ |

CANCELLED is optional in the assignment and is not implemented. Insufficient funds is terminal for that payment; after recharging, the client can submit a new payment with a new key.

## Quality gates

1. Install pinned direct dependencies, validate Prisma, compile with strict TypeScript and run architecture, domain, account, auth, reporting, broker, relay and service unit tests.
2. Run real HTTP and broker integration tests through the gateway with two API and three worker replicas. Run Chromium against the real admin panel: authorization failure/success, provisioning, credit, details, transactions, all report periods and clearing the session.
3. Stop all workers and then separately stop RabbitMQ; accept a payment during each outage, restart dependencies and prove one debit. Stop Redis; require liveness 200, readiness 503 and protected requests 503. Restore and verify readiness. Restart PostgreSQL and check liveness versus readiness and successful recovery.
4. Production defenses: a fresh authenticated identity receives exactly 600 allowed requests and one HTTP 429 within a Redis window while alternating between two actual API replica IPs; the standard gateway sheds burst traffic with 429 and no 5xx.
5. Collect V8 execution data from unit tests and all application replicas, including graceful shutdown. c8 includes every compiled backend file (including unexecuted files), excludes dependencies and tests, generates HTML/LCOV/JSON, and fails below 80% in any of lines, branches, functions or statements. This is aggregate backend coverage, not an assertion of every file independently achieving 80%. Core unit coverage is checked separately.
6. Run isolated high-capacity profile. Production quotas remain unchanged. The load overlay raises authenticated and ingress budgets so successful throughput, rather than only intentional throttling, is exercised.
7. Reconcile all accounts and payment/debit records after the pressure tests. Zero invariant violations, zero nonterminal payments, zero unpublished outbox rows, zero unexpected HTTP statuses and zero network errors are required.

## Workload

A wave issues every request concurrently from the load generator without sequential awaits. It records client-side peak outstanding calls, duration, throughput, status distribution, p50/p95/p99/max by endpoint and overall. It does not claim that every request executes a database transaction simultaneously.

Default isolated CI workload:
- 2,000 concurrent requests mixed across all 14 HTTP routes.
- 1,000 concurrent requests **per route** in 14 independent waves, including public UI assets, health, privileged reports and financial writes.
- 2,000 concurrent unique payments against one wallet funded for exactly 1,000 payments; exactly 1,000 successful and 1,000 insufficient-funds outcomes.
- 2,000 concurrent copies of one payment submission; exactly one payment and one debit.
- 2,000 concurrent copies of one recharge; exactly one ledger credit.
- At least 22,000 measured HTTP requests, excluding fixture setup, reconciliation queries and ordinary E2E tests.

Each wave requires zero unexpected statuses and p95 <= 5,000 ms and p99 <= 10,000 ms for both aggregate and per-route observations. A failed latency or HTTP-status gate is recorded rather than aborting later endpoint waves; the pressure job still fails at the end if any gate failed. Queue drain is independently bounded at 180 seconds per measured payment group. These are deliberately explicit CI acceptance thresholds, not a measured SLA or a production performance promise. Dedicated hardware should establish tighter sustained-traffic targets (for example p95 <= 1,000 ms) after baseline measurement. The suite can be increased to 5,000 concurrent outstanding requests per wave via environment overrides. This is burst/pressure testing; a multi-hour soak, arrival-rate saturation curve and multi-host failover remain separate tests.

## Reproduce

Use the GitHub Actions Quality gates workflow (push, PR, or manual dispatch). It runs separate verification and pressure jobs on independent fresh stacks so a coverage failure cannot suppress the pressure run. Both jobs upload evidence even when a gate fails. Inspect the failure logs before changing thresholds.

For local execution use an isolated Compose project and real Docker. Generate fresh test credentials as described in README. Create .test-results/raw and allow the non-root test containers to write to the directory. Use compose.yaml + compose.test.yaml for coverage/fault tests and compose.yaml + compose.load.yaml for capacity tests. The workflow is the canonical command sequence. Remove containers and volumes afterwards; never run destructive teardown against a production Compose project.

Artifacts: .test-results/coverage (HTML/LCOV/JSON), .test-results/load-report.json, CI command logs. A missing report or failed gate is NOT a passing result. Coverage and latency claims must quote actual generated artifacts, date, hardware and configuration.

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

### Replica topology regression (run 46439965612)

The run passed pressure, coverage, browser, unit, integration and recovery gates. The cross-replica rate-limit test correctly failed because `docker compose run` without `--no-deps` reconciled the initial two APIs and three workers down to one of each. Test overlays now declare their scale, all one-off tests use `--no-deps`, and `test/assert-replicas.sh` asserts the running replica count before and after the integration and pressure suites and before distributed throttling. No acceptance threshold was reduced.
