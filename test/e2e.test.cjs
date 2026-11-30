/**
 * Financial integration tests for concurrent requests, replays, retry exhaustion and ledger reconciliation.
 */

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const amqp = require('amqplib');
// These tests use real PostgreSQL, RabbitMQ, Redis and the gateway, not mocks.
const db = new PrismaClient();
const base = process.env.API_URL || 'http://localhost:3000';
const admin = process.env.ADMIN_TOKEN;
const sleep = ms => new Promise(r => setTimeout(r, ms));
after(async () => db.$disconnect());

async function request(path, { method = 'GET', token = admin, body, key } = {}) {
  const headers = { Authorization: `Bearer ${token}` };
  if (body)
    headers['Content-Type'] = 'application/json';
  if (key)
    headers['Idempotency-Key'] = key;
  const response = await fetch(base + path, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000)
  });
  return { status: response.status, data: await response.json() };
}

async function create(balance = 0) {
  const r = await request('/v1/admin/users', { method: 'POST', body: { name: 'E2E-' + randomUUID() } });
  assert.equal(r.status, 201);
  const u = r.data;
  if (balance) {
    const c = await credit(u, balance, randomUUID());
    assert.equal(c.status, 200);
  }
  return u;
}

function credit(u, amount, key, reference = 'topup') {
  return request(`/v1/admin/users/${u.id}/credits`, { method: 'POST', key, body: { amount, reference } });
}

function submit(u, amount, key = randomUUID(), reference = 'invoice') {
  return request('/v1/payments', {
    method: 'POST',
    token: u.token,
    key,
    body: { userId: u.id, amount, reference, description: 'E2E payment' }
  });
}

async function finished(u, id) {
  for (let i = 0; i < 150; i++) {
    const r = await request(`/v1/payments/${id}`, { token: u.token });
    assert.equal(r.status, 200);
    if (['SUCCEEDED', 'FAILED'].includes(r.data.status))
      return r.data;
    await sleep(200);
  }
  throw Error('Payment never finished: ' + id);
}
// The ledger is an independent accounting check; never trust the balance alone.

async function reconcile(u) {
  const user = await db.user.findUniqueOrThrow({ where: { id: u.id } });
  const rows = await db.transaction.findMany({ where: { userId: u.id } });
  const balance = rows.reduce((n, r) => n + (r.type === 'CREDIT' ? r.amount : -r.amount), 0n);
  assert.equal(user.balance, balance);
  assert.ok(balance >= 0n);
  return { balance, rows };
}

test('concurrent payments, idempotency, ledger, auth, reports and broker redelivery', { timeout: 120000 }, async () => {
  const u = await create(1000), other = await create();
  // Concurrent replays must all return one payment ID; changed payloads must conflict.
  const key = randomUUID();
  const duplicates = await Promise.all(Array.from({ length: 12 }, () => submit(u, 100, key)));
  for (const r of duplicates)
    assert.equal(r.status, 202);
  assert.equal(new Set(duplicates.map(r => r.data.id)).size, 1);
  const id = duplicates[0].data.id;
  assert.equal((await submit(u, 101, key)).status, 409);
  assert.equal((await request(`/v1/payments/${id}`, { token: other.token })).status, 404);
  assert.equal((await request('/v1/admin/users', { token: u.token })).status, 403);
  assert.equal((await submit(u, -1)).status, 400);
  // Eight retries of the same top-up must increase the balance only once.
  const creditKey = randomUUID();
  const credits = await Promise.all(Array.from({ length: 8 }, () => credit(u, 100, creditKey)));
  assert.ok(credits.every(r => r.status === 200));
  assert.equal(new Set(credits.map(r => r.data.id)).size, 1);
  assert.equal((await credit(u, 101, creditKey)).status, 409);
  // The total accepted payment amount exceeds funds; exactly eleven debits may commit.
  const burst = await Promise.all(Array.from({ length: 20 }, () => submit(u, 100)));
  assert.ok(burst.every(r => r.status === 202));
  // Poll the database in batches to avoid using up the HTTP rate-limit budget.
  const ids = [id, ...burst.map(r => r.data.id)];
  let rows = [];
  for (let i = 0; i < 150; i++) {
    rows = await db.paymentRequest.findMany({ where: { id: { in: ids } } });
    if (rows.length === ids.length && rows.every(p => ['SUCCEEDED', 'FAILED'].includes(p.status)))
      break;
    await sleep(200);
  }
  assert.equal(rows.filter(p => p.status === 'SUCCEEDED').length, 11);
  assert.equal(rows.filter(p => p.failureReason === 'INSUFFICIENT_FUNDS').length, 10);
  // Republish a committed payment to emulate lost acknowledgement and broker redelivery.
  const success = rows.find(p => p.status === 'SUCCEEDED');
  const conn = await amqp.connect(process.env.AMQP_URL);
  try {
    const ch = await conn.createConfirmChannel();
    ch.sendToQueue('credit.payments.v1', Buffer.from(JSON.stringify({ paymentId: success.id, attempt: success.attempt })), { persistent: true });
    await ch.waitForConfirms();
    await ch.close();
  } finally {
    await conn.close();
  }
  await sleep(1000);
  // Independent ledger summation must agree with the stored aggregate balance.
  const result = await reconcile(u);
  assert.equal(result.balance, 0n);
  assert.equal(result.rows.filter(r => r.type === 'DEBIT').length, 11);
  assert.equal(await db.transaction.count({ where: { paymentId: success.id } }), 1);
  const status = await request(`/v1/payments/${success.id}`, { token: u.token });
  assert.deepEqual(status.data.events.map(e => e.type), ['CREATED', 'QUEUED', 'PROCESSING_STARTED', 'SUCCEEDED']);
  const usage = await request(`/v1/admin/users/${u.id}/usage`);
  assert.equal(usage.data[0].credits, '1100');
  assert.equal(usage.data[0].debits, '1100');
  const from = new Date(Date.now() - 86400000).toISOString(), to = new Date(Date.now() + 86400000).toISOString();
  const report = await request('/v1/admin/reports?' + new URLSearchParams({ period: 'day', from, to }));
  assert.equal(report.status, 200);
  assert.ok(report.data.length > 0);
});
// A deterministic failure after the tentative debit exercises rollback and bounded retries.

test('forced technical failure rolls back every debit and exhausts retry budget', { timeout: 60000, skip: process.env.SIMULATE_FAILURES !== 'true' }, async () => {
  const u = await create(1000);
  const r = await submit(u, 100, randomUUID(), 'FAIL-test');
  assert.equal(r.status, 202);
  const p = await finished(u, r.data.id);
  assert.equal(p.status, 'FAILED');
  assert.equal(p.failureReason, 'TECHNICAL_RETRIES_EXHAUSTED');
  assert.equal(p.attempt, 4);
  assert.equal(p.events.filter(e => e.type === 'RETRY_TRIGGERED').length, 3);
  assert.equal(p.events.filter(e => e.type === 'ATTEMPT_ERROR').length, 4);
  assert.equal((await reconcile(u)).balance, 1000n);
  assert.equal(await db.transaction.count({ where: { paymentId: p.id } }), 0);
});
