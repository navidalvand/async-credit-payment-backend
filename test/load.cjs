/**
 * Burst load harness for isolated synthetic accounts. Latency and accounting gates must both pass.
 */

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { writeFileSync, mkdirSync } = require('node:fs');
const { PrismaClient } = require('@prisma/client');
const { base, request, expectStatus, waitFor } = require('./support/http.cjs');

// Destructive fixture creation is allowed only on an explicitly enabled, isolated test stack.
assert.equal(process.env.LOAD_TEST_CONFIRM, 'isolated-test-stack');
assert.ok(['gateway', 'localhost', '127.0.0.1'].includes(new URL(base).hostname));
assert.ok(['postgres', 'localhost', '127.0.0.1'].includes(new URL(process.env.DATABASE_URL).hostname));
function integer(name, fallback, min, max) {
  const value = Number(process.env[name] || fallback);
  assert.ok(Number.isInteger(value) && value >= min && value <= max, name);
  return value;
}
const concurrency = integer('LOAD_CONCURRENCY', 2000, 1000, 5000);
const perRoute = integer('LOAD_PER_ROUTE', 1000, 1000, 5000);
const p95Limit = integer('LOAD_P95_MS', 5000, 100, 30000);
const p99Limit = integer('LOAD_P99_MS', 10000, 100, 30000);
const drainMs = integer('LOAD_DRAIN_MS', 180000, 1000, 900000);
const db = new PrismaClient();
const tag = 'load-' + randomUUID();
const measurements = [];
const gateFailures = [];
function gate(condition, message) {
  if (!condition) {
    gateFailures.push(message);
    console.error('GATE FAILED: ' + message);
  }
}
async function scenario(label, work) {
  try { await work(); }
  catch (error) { gate(false, label + ': ' + error.message); }
}
const normalPayments = new Set();

/** Nearest-rank percentile of observed client latencies, in milliseconds. */
function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] * 100) / 100;
}
/** Report errors and latency independently: a fast failure is still a failure. */
function stats(rows, duration) {
  const latencies = rows.map((r) => r.ms);
  return {
    requests: rows.length, unexpected: rows.filter((r) => !r.ok).length,
    p50: percentile(latencies, 0.50), p95: percentile(latencies, 0.95),
    p99: percentile(latencies, 0.99), max: Math.round(Math.max(...latencies)),
    requestsPerSecond: Math.round(rows.length * 1000 / Math.max(1, duration)),
    statuses: rows.reduce((counts, r) => ({ ...counts, [r.status]: (counts[r.status] || 0) + 1 }), {}),
  };
}

// A single wave creates N outstanding client requests without pacing or sequential awaits.
// This measures client-observed latency, not server-side simultaneous transaction count.
async function wave(label, cases) {
  const started = performance.now();
  let active = 0, peak = 0;
  const rows = await Promise.all(cases.map(async (c) => {
    active += 1;
    peak = Math.max(peak, active);
    const t = performance.now();
    try {
      const result = await request(c.path, c.options);
      const write = c.status === 201 || c.status === 202 || c.route.startsWith('POST ');
      const ok = result.status === c.status && (!write || typeof result.data?.id === 'string');
      if (ok && c.normalPayment) normalPayments.add(result.data.id);
      return { route: c.route, status: result.status, ok, ms: performance.now() - t, data: result.data };
    } catch (error) {
      return { route: c.route, status: 0, ok: false, ms: performance.now() - t, error: error.name };
    } finally { active -= 1; }
  }));
  const duration = performance.now() - started;
  const overall = stats(rows, duration);
  const routes = Object.fromEntries([...new Set(rows.map((r) => r.route))].map((route) =>
    [route, stats(rows.filter((r) => r.route === route), duration)]));
  const result = { label, peakOutstanding: peak, durationMs: Math.round(duration), overall, routes };
  measurements.push(result);
  console.log(JSON.stringify(result));
  gate(peak === cases.length, label + ': all requests must be issued concurrently');
  for (const [name, s] of Object.entries({ overall, ...routes })) {
    gate(s.unexpected === 0, label + ': ' + s.unexpected + ' unexpected responses on ' + name);
    gate(s.p95 <= p95Limit, label + ': p95 exceeded on ' + name);
    gate(s.p99 <= p99Limit, label + ': p99 exceeded on ' + name);
  }
  return rows;
}

const adminUserPath = (u) => '/v1/admin/users/' + u.id;
const post = (body, key, token) => ({ method: 'POST', body, key, token });
const paymentCase = (u, reference, key = randomUUID(), normalPayment = false) => ({
  route: 'POST /v1/payments', path: '/v1/payments', status: 202, normalPayment,
  options: post({ userId: u.id, amount: 1, reference, description: 'Isolated load test' }, key, u.token),
});
const creditCase = (u, amount, reference, key = randomUUID()) => ({
  route: 'POST /v1/admin/users/:id/credits', path: adminUserPath(u) + '/credits',
  status: 200, options: post({ amount, reference }, key),
});
async function create(balance) {
  const u = await expectStatus('/v1/admin/users', post({ name: tag + '-' + randomUUID() }), 201);
  if (balance) await expectStatus(adminUserPath(u) + '/credits', post({ amount: balance, reference: tag }, randomUUID()), 200);
  return u;
}
/** Poll terminal states in bounded chunks to avoid making the test itself a DB bottleneck. */
async function terminal(ids) {
  const unique = [...new Set(ids)];
  const batches = [];
  for (let i = 0; i < unique.length; i += 500) batches.push(unique.slice(i, i + 500));
  const started = performance.now();
  const rows = await waitFor(async () => {
    const result = (await Promise.all(batches.map((batch) => db.paymentRequest.findMany({
      where: { id: { in: batch }, status: { in: ['SUCCEEDED', 'FAILED'] } },
    })))).flat();
    return result.length === unique.length ? result : null;
  }, { timeout: drainMs, description: 'terminal payments (' + unique.length + ')' });
  measurements.push({ label: 'payment-drain', count: unique.length, durationMs: Math.round(performance.now() - started) });
  return rows;
}
async function reconcile() {
  // Cross-account, independently computed invariants: any returned row is a failure.
  const result = await db.$transaction(async (tx) => ({
    balances: await tx.$queryRawUnsafe("SELECT u.id FROM users u LEFT JOIN transactions t ON t.user_id=u.id GROUP BY u.id,u.balance HAVING u.balance < 0 OR u.balance <> COALESCE(SUM(CASE WHEN t.type='CREDIT' THEN t.amount ELSE -t.amount END),0)"),
    debits: await tx.$queryRawUnsafe("SELECT p.id FROM payment_requests p LEFT JOIN transactions t ON t.payment_id=p.id WHERE (p.status='SUCCEEDED' AND (t.id IS NULL OR t.type<>'DEBIT' OR t.user_id<>p.user_id OR t.amount<>p.amount OR t.reference<>p.reference)) OR (p.status<>'SUCCEEDED' AND t.id IS NOT NULL)"),
    duplicates: await tx.$queryRawUnsafe("SELECT payment_id FROM transactions WHERE payment_id IS NOT NULL GROUP BY payment_id HAVING COUNT(*)<>1"),
    intent: await tx.$queryRawUnsafe("SELECT p.id FROM payment_requests p LEFT JOIN outbox o ON o.payment_id=p.id AND o.attempt=p.attempt WHERE p.status='QUEUED' AND o.id IS NULL"),
  }), { isolationLevel: 'RepeatableRead' });
  for (const [name, violations] of Object.entries(result)) assert.equal(violations.length, 0, name);
}

/** Prepare isolated fixtures, exercise every route, then verify the financial invariants. */
async function main() {
  await waitFor(async () => {
    try { return (await request('/health/ready', { token: null })).status === 200; }
    catch { return false; }
  }, { description: 'capacity stack readiness' });
  const wallets = [];
  for (let i = 0; i < 32; i++) wallets.push(await create(100000));
  const seed = await expectStatus('/v1/payments', paymentCase(wallets[0], tag).options, 202);
  assert.equal((await terminal([seed.id]))[0].status, 'SUCCEEDED');
  const from = new Date(Date.now() - 86400000).toISOString();
  const to = new Date(Date.now() + 86400000).toISOString();
  const get = (route, path, token) => ({ route, path, status: 200, options: { token } });
  // One factory per public or protected HTTP route; writes use synthetic data only.
  const factories = [
    () => get('GET /health/live', '/health/live', null),
    () => get('GET /health/ready', '/health/ready', null),
    () => get('GET /admin', '/admin', null),
    () => get('GET /admin.js', '/admin.js', null),
    (u) => get('GET /v1/users/:id/balance', '/v1/users/' + u.id + '/balance', u.token),
    () => get('GET /v1/payments/:id', '/v1/payments/' + seed.id, wallets[0].token),
    (u) => paymentCase(u, tag, randomUUID(), true),
    () => ({ route: 'POST /v1/admin/users', path: '/v1/admin/users', status: 201, options: post({ name: tag + '-' + randomUUID() }) }),
    (u) => creditCase(u, 1, tag),
    () => get('GET /v1/admin/users', '/v1/admin/users?take=10'),
    (u) => get('GET /v1/admin/users/:id', adminUserPath(u)),
    (u) => get('GET /v1/admin/users/:id/transactions', adminUserPath(u) + '/transactions?take=10'),
    (u) => get('GET /v1/admin/users/:id/usage', adminUserPath(u) + '/usage'),
    (_, i) => get('GET /v1/admin/reports', '/v1/admin/reports?' + new URLSearchParams({ period: ['day', 'month', 'year'][i % 3], from, to })),
  ];
  await wave('mixed-all-14-routes', Array.from({ length: concurrency }, (_, i) =>
    factories[i % factories.length](wallets[i % wallets.length], i)));
  for (const [i, factory] of factories.entries()) {
    await wave('per-route-' + (i + 1), Array.from({ length: perRoute }, (_, j) => factory(wallets[j % wallets.length], j)));
  }
  await scenario('normal payment drain', async () => {
    assert.ok(normalPayments.size > 0);
    assert.ok((await terminal([...normalPayments])).every((p) => p.status === 'SUCCEEDED'));
  });

  // Hot-wallet overspend: N different keys compete for exactly floor(N/2) credits.
  await scenario('hot wallet accounting', async () => {
    const funds = Math.floor(concurrency / 2);
    const hot = await create(funds);
    const burst = await wave('hot-wallet-overspend', Array.from({ length: concurrency }, () => paymentCase(hot, tag)));
    const accepted = burst.filter((r) => r.ok);
    const outcomes = await terminal(accepted.map((r) => r.data.id));
    gate(outcomes.length === concurrency, 'hot wallet: all requests must be accepted');
    // Include committed requests even when their HTTP response was lost under overload.
    const persisted = await db.paymentRequest.findMany({ where: { userId: hot.id } });
    const allOutcomes = await terminal(persisted.map((p) => p.id));
    const successes = Math.min(funds, allOutcomes.length);
    assert.equal(allOutcomes.filter((p) => p.status === 'SUCCEEDED').length, successes);
    assert.equal(allOutcomes.filter((p) => p.failureReason === 'INSUFFICIENT_FUNDS').length, allOutcomes.length - successes);
    assert.equal((await db.user.findUniqueOrThrow({ where: { id: hot.id } })).balance, BigInt(funds - successes));
  });

  // Same-key storms must collapse to one logical debit and one logical top-up.
  await scenario('payment and recharge replay accounting', async () => {
    const replay = await create(10);
    const key = randomUUID();
    const duplicates = await wave('payment-idempotency-storm', Array.from({ length: concurrency }, () => paymentCase(replay, tag, key)));
    const ids = [...new Set(duplicates.filter((r) => r.ok).map((r) => r.data.id))];
    gate(ids.length === 1, 'payment replay responses must expose one payment ID');
    const persisted = await db.paymentRequest.findMany({ where: { userId: replay.id, idempotencyKey: key } });
    gate(persisted.length === 1, 'payment replay must create exactly one persisted payment');
    if (persisted.length === 1) {
      const [payment] = await terminal([persisted[0].id]);
      gate(payment.status === 'SUCCEEDED', 'replay payment must succeed');
      gate(await db.transaction.count({ where: { paymentId: payment.id } }) === 1, 'replay must debit once');
    }
    const creditKey = randomUUID();
    const credits = await wave('credit-idempotency-storm', Array.from({ length: concurrency }, () => creditCase(replay, 5, tag, creditKey)));
    assert.equal(new Set(credits.filter((r) => r.ok).map((r) => r.data.id)).size, 1);
    assert.equal(await db.transaction.count({ where: { userId: replay.id, creditKey } }), 1);
    assert.equal((await db.user.findUniqueOrThrow({ where: { id: replay.id } })).balance, 14n);
  });

  await scenario('global drain and reconciliation', async () => {
    await waitFor(async () => (await db.outbox.count({ where: { publishedAt: null } })) === 0,
      { timeout: drainMs, description: 'outbox drain' });
    assert.equal(await db.paymentRequest.count({ where: { status: { in: ['PENDING', 'QUEUED', 'PROCESSING'] } } }), 0);
    await reconcile();
  });
  assert.equal(gateFailures.length, 0, gateFailures.join('\n'));
  console.log('All pressure scenarios and financial invariants passed.');
}

// Persist evidence even after failed assertions so CI can explain a failed gate.
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {
  try {
    const output = process.env.LOAD_REPORT_DIR || '/test-results';
    mkdirSync(output, { recursive: true });
    writeFileSync(output + '/load-report.json', JSON.stringify({
      concurrency, perRoute, p95Limit, p99Limit, passed: !process.exitCode, gateFailures, measurements,
    }, null, 2));
  } finally { await db.$disconnect(); }
});
