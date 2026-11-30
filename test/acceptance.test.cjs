/**
 * Black-box HTTP acceptance against actual replicas and services, with independent database assertions.
 */

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const amqp = require('amqplib');
const { request, expectStatus, waitFor } = require('./support/http.cjs');

const db = new PrismaClient();
after(() => db.$disconnect());
const post = (body, key, token) => ({ method: 'POST', body, key, token });
const from = new Date(Date.now() - 86400000).toISOString();
const to = new Date(Date.now() + 86400000).toISOString();
const report = (period, start = from, end = to) =>
  '/v1/admin/reports?' + new URLSearchParams({ period, from: start, to: end });

test('all 14 HTTP routes: valid contracts, authorization, validation and exact money', { timeout: 120000 }, async () => {
  // Public probes and static assets must work without credentials.
  for (const route of ['/health/live', '/health/ready', '/admin', '/admin.js']) {
    const r = await request(route, { token: null });
    assert.equal(r.status, 200, route);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    if (route === '/admin') assert.match(r.headers.get('content-type'), /text\/html/);
    if (route === '/admin.js') assert.match(r.headers.get('content-type'), /javascript/);
  }
  const user = await expectStatus('/v1/admin/users', post({ name: 'acceptance-' + randomUUID() }), 201);
  const other = await expectStatus('/v1/admin/users', post({ name: 'other-' + randomUUID() }), 201);
  assert.match(user.token, /^[a-f0-9]{64}$/);
  assert.equal(user.balance, '0');
  assert.equal('tokenHash' in user, false);
  const account = '/v1/admin/users/' + user.id;
  const balance = '/v1/users/' + user.id + '/balance';
  const creditKey = randomUUID();
  await expectStatus(account + '/credits', post({ amount: 300, reference: 'acceptance-credit' }, creditKey), 200);
  const snapshot = await expectStatus(balance, { token: user.token }, 200);
  assert.equal(snapshot.balance, '300');
  const body = { userId: user.id, amount: 100, reference: 'acceptance-payment', description: 'Contract test' };
  const id = (await expectStatus('/v1/payments', post(body, randomUUID(), user.token), 202)).id;
  const completed = await waitFor(async () => {
    const p = await db.paymentRequest.findUniqueOrThrow({ where: { id } });
    return ['SUCCEEDED', 'FAILED'].includes(p.status) ? p : null;
  }, { description: 'accepted payment completion' });
  assert.equal(completed.status, 'SUCCEEDED');
  const payment = await expectStatus('/v1/payments/' + id, { token: user.token }, 200);
  assert.equal(payment.amount, '100');
  assert.equal(payment.status, 'SUCCEEDED');
  assert.deepEqual(payment.events.map((e) => e.type), ['CREATED', 'QUEUED', 'PROCESSING_STARTED', 'SUCCEEDED']);
  const list = await expectStatus('/v1/admin/users?skip=0&take=1', {}, 200);
  assert.equal(list.length, 1);
  assert.ok(list.every((u) => !('tokenHash' in u) && !('token' in u)));
  assert.equal((await expectStatus(account, {}, 200)).balance, '200');
  const ledger = await expectStatus(account + '/transactions?take=100', {}, 200);
  assert.equal(ledger.length, 2);
  assert.equal(ledger.filter((t) => t.type === 'DEBIT').length, 1);
  const usage = await expectStatus(account + '/usage', {}, 200);
  assert.deepEqual(usage[0], { credits: '300', debits: '100', payment_count: '1' });
  for (const period of ['day', 'month', 'year']) {
    const rows = await expectStatus(report(period), {}, 200);
    assert.ok(rows.length > 0);
    for (const row of rows) {
      assert.match(row.credits, /^\d+$/);
      assert.match(row.debits, /^\d+$/);
      assert.match(row.transactions, /^\d+$/);
    }
  }

  // Access boundaries, including resource ownership and token confidentiality.
  await expectStatus(balance, { token: null }, 401);
  await expectStatus(balance, { token: 'x'.repeat(64) }, 401);
  await expectStatus(balance, { token: other.token }, 403);
  await expectStatus('/v1/payments/' + id, { token: other.token }, 404);
  await expectStatus('/v1/payments', post(body, randomUUID(), other.token), 403);
  for (const route of ['/v1/admin/users', account, account + '/transactions', account + '/usage', report('day')]) {
    await expectStatus(route, { token: user.token }, 403);
  }
  await expectStatus('/v1/admin/users', post({ name: 'forbidden' }, undefined, user.token), 403);
  await expectStatus(account + '/credits', post({ amount: 1, reference: 'forbidden' }, randomUUID(), user.token), 403);

  // Invalid requests must neither create payment rows nor change the wallet.
  const before = await db.paymentRequest.count({
    where: { userId: user.id },
  });
  for (const amount of [0, -1, 1.5, '100', 1000000000001]) {
    await expectStatus('/v1/payments', post({ ...body, amount }, randomUUID(), user.token), 400);
  }
  for (const invalid of [{ ...body, description: '' }, { ...body, userId: 'bad' }, { ...body, unexpected: true }]) {
    await expectStatus('/v1/payments', post(invalid, randomUUID(), user.token), 400);
  }
  for (const key of [undefined, 'short', 'x'.repeat(129)]) {
    await expectStatus('/v1/payments', post(body, key, user.token), 400);
  }
  await expectStatus(account + '/credits', post({ amount: 0, reference: 'bad' }, randomUUID()), 400);
  await expectStatus(account + '/credits', post({ amount: 1, reference: 'bad' }), 400);
  await expectStatus('/v1/admin/users', post({ name: '' }), 400);
  await expectStatus('/v1/admin/users?take=101', {}, 400);
  await expectStatus('/v1/admin/users?skip=-1', {}, 400);
  await expectStatus('/v1/payments/invalid', { token: user.token }, 400);
  await expectStatus('/v1/admin/users/' + randomUUID(), {}, 404);
  await expectStatus('/v1/payments/' + randomUUID(), { token: user.token }, 404);
  await expectStatus(report('week'), {}, 400);
  await expectStatus(report('day', to, from), {}, 400);
  await expectStatus(report('day', '2000-01-01T00:00:00Z', to), {}, 400);
  assert.equal(await db.paymentRequest.count({ where: { userId: user.id } }), before);
  assert.equal((await expectStatus(balance, { token: user.token }, 200)).balance, '200');
});

test('invalid broker payload is dead-lettered without creating a payment', { timeout: 30000 }, async () => {
  const connection = await amqp.connect(process.env.AMQP_URL);
  const channel = await connection.createConfirmChannel();
  const payload = Buffer.from('not-json-' + randomUUID());
  try {
    channel.sendToQueue('credit.payments.v1', payload, { persistent: true });
    await channel.waitForConfirms();
    const message = await waitFor(async () => {
      const delivery = await channel.get('credit.payments.invalid.v1', { noAck: false });
      if (!delivery) return null;
      channel.ack(delivery);
      return delivery;
    }, { timeout: 15000, description: 'invalid-message DLQ' });
    assert.equal(message.content.toString(), payload.toString());
  } finally {
    await channel.close();
    await connection.close();
  }
});

test('credit ceiling and idempotency keys are scoped to each account; reports reconcile exactly', { timeout: 120000 }, async () => {
  const one = await expectStatus('/v1/admin/users', post({ name: 'ceiling-' + randomUUID() }), 201);
  const two = await expectStatus('/v1/admin/users', post({ name: 'scope-' + randomUUID() }), 201);
  const key = randomUUID();
  const credit = (u, amount, k = key) => expectStatus('/v1/admin/users/' + u.id + '/credits', post({ amount, reference: 'ceiling' }, k), 200);
  await credit(one, 1000000000000);
  await credit(two, 100);
  await expectStatus('/v1/admin/users/' + one.id + '/credits', post({ amount: 1, reference: 'excess' }, randomUUID()), 409);
  assert.equal((await db.user.findUniqueOrThrow({ where: { id: one.id } })).balance, 1000000000000n);
  assert.equal(await db.transaction.count({ where: { userId: one.id } }), 1);
  const payKey = randomUUID();
  const submit = (u) => expectStatus('/v1/payments', post({ userId: u.id, amount: 1, reference: 'scope', description: 'Scoped key' }, payKey, u.token), 202);
  const ids = [(await submit(one)).id, (await submit(two)).id];
  assert.notEqual(ids[0], ids[1]);
  await waitFor(async () => (await db.paymentRequest.count({ where: { id: { in: ids }, status: 'SUCCEEDED' } })) === 2, { description: 'scoped payments' });
  // Recompute the same UTC reporting window directly from the ledger.
  const txs = await db.transaction.findMany({
    where: { createdAt: { gte: new Date(from), lt: new Date(to) } },
  });
  const totals = txs.reduce((sum, tx) => {
    sum[tx.type] += tx.amount;
    return sum;
  }, { CREDIT: 0n, DEBIT: 0n });
  for (const period of ['day', 'month', 'year']) {
    const rows = await expectStatus(report(period), {}, 200);
    assert.equal(rows.reduce((n, r) => n + BigInt(r.credits), 0n), totals.CREDIT);
    assert.equal(rows.reduce((n, r) => n + BigInt(r.debits), 0n), totals.DEBIT);
    assert.equal(rows.reduce((n, r) => n + BigInt(r.transactions), 0n), BigInt(txs.length));
  }
});
