/**
 * Boundary tests for authentication, accounts, configuration, broker confirms and dependency failures.
 */

require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { AccountsService } = require('../dist/accounts/accounts.service');
const { PaymentsService } = require('../dist/payments/payments.service');
const { PaymentProcessorService } = require('../dist/payments/payment-processor.service');
const { PaymentConsumerService } = require('../dist/worker/payment-consumer.service');
const { OutboxRelayService } = require('../dist/worker/outbox-relay.service');
const { publish, topology, QUEUE, DLQ } = require('../dist/worker/rabbitmq.transport');
const { AuthGuard } = require('../dist/auth/guards/auth.guard');
const { requireOwnership } = require('../dist/auth/utils/ownership.util');
const { requireIdempotencyKey } = require('../dist/common/utils/idempotency-key.util');
const { sha256 } = require('../dist/common/utils/hash.util');
const { required, adminToken, rateLimitBudget } = require('../dist/config/environment');
const { HealthController } = require('../dist/health/health.controller');
const { RateLimitService } = require('../dist/redis/rate-limit.service');
const { PrismaService } = require('../dist/database/prisma.service');
const { ReportsService } = require('../dist/reports/reports.service');
const { SimulatedTechnicalError } = require('../dist/payments/domain/payment-policy');

const userId = 'c67a9e85-2aad-4e8d-a5af-a781822d64d1';
const paymentId = 'a67a9e85-2aad-4e8d-a5af-a781822d64d1';
const job = { paymentId, attempt: 1 };
const validAdmin = 'a'.repeat(64);
const validUser = 'b'.repeat(64);
const httpError = (status) => (error) => error.getStatus() === status;

/** Restore global environment state even if an assertion fails. */
function withEnv(changes, work) {
  const prior = Object.fromEntries(Object.keys(changes).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(changes)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return Promise.resolve().then(work).finally(() => {
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

test('configuration fails closed and preserves production rate defaults', async () => {
  await withEnv({ ADMIN_TOKEN: undefined, RATE_LIMIT_ADMIN: undefined, RATE_LIMIT_USER: undefined }, async () => {
    assert.throws(() => required('ADMIN_TOKEN'), /Missing/);
    assert.throws(adminToken, /Missing/);
    assert.equal(rateLimitBudget('admin'), 1000);
    assert.equal(rateLimitBudget('user'), 600);
    process.env.ADMIN_TOKEN = 'short';
    assert.throws(adminToken, /random ADMIN_TOKEN/);
    process.env.ADMIN_TOKEN = 'replace-with-' + 'x'.repeat(40);
    assert.throws(adminToken, /random ADMIN_TOKEN/);
    process.env.ADMIN_TOKEN = validAdmin;
    assert.equal(adminToken(), validAdmin);
    for (const invalid of ['0', '-1', 'NaN', '1.5', '1000001']) {
      process.env.RATE_LIMIT_USER = invalid;
      assert.throws(() => rateLimitBudget('user'), /Invalid RATE_LIMIT_USER/);
    }
    process.env.RATE_LIMIT_USER = '2000';
    assert.equal(rateLimitBudget('user'), 2000);
  });
});

test('ownership and idempotency guards reject invalid input', () => {
  requireOwnership({ role: 'admin' }, userId);
  requireOwnership({ role: 'user', userId }, userId);
  assert.throws(() => requireOwnership({ role: 'user', userId: 'other' }, userId), httpError(403));
  for (const key of [undefined, '', 'short', 'bad key 123', 'x'.repeat(129)]) {
    assert.throws(() => requireIdempotencyKey(key), httpError(400));
  }
  assert.equal(requireIdempotencyKey('valid-key_123'), 'valid-key_123');
});

test('authentication, role authorization, identity rate limiting and Redis fail-closed', async () => {
  await withEnv({ ADMIN_TOKEN: validAdmin, RATE_LIMIT_USER: undefined, RATE_LIMIT_ADMIN: undefined }, async () => {
    let access = 'user', allowed = true, offline = false;
    const calls = [];
    const guard = new AuthGuard(
      { getAllAndOverride: () => access },
      { user: { findUnique: async ({ where }) => where.tokenHash === sha256(validUser) ? { id: userId } : null } },
      { allow: async (...args) => { calls.push(args); if (offline) throw Error('Redis offline'); return allowed; } },
    );
    function context(token) {
      const req = { headers: token ? { authorization: 'Bearer ' + token } : {} };
      return { req, ctx: { getHandler: () => null, getClass: () => null, switchToHttp: () => ({ getRequest: () => req }) } };
    }
    access = 'public';
    assert.equal(await guard.canActivate(context().ctx), true);
    access = 'user';
    await assert.rejects(guard.canActivate(context().ctx), httpError(401));
    await assert.rejects(guard.canActivate(context('x'.repeat(64)).ctx), httpError(401));
    const u = context(validUser);
    assert.equal(await guard.canActivate(u.ctx), true);
    assert.deepEqual(u.req.identity, { role: 'user', userId });
    assert.deepEqual(calls.at(-1), [userId, 600]);
    access = 'admin';
    await assert.rejects(guard.canActivate(context(validUser).ctx), httpError(403));
    const a = context(validAdmin);
    assert.equal(await guard.canActivate(a.ctx), true);
    assert.deepEqual(a.req.identity, { role: 'admin' });
    assert.deepEqual(calls.at(-1), ['admin', 1000]);
    allowed = false;
    await assert.rejects(guard.canActivate(context(validAdmin).ctx), httpError(429));
    offline = true;
    await assert.rejects(guard.canActivate(context(validAdmin).ctx), httpError(503));
  });
});

test('account token issuance stores only digest; reads use explicit public projection', async () => {
  let createArgs, getArgs, listArgs, transactionArgs;
  const row = { id: userId, name: 'Wallet', balance: 0n };
  const db = {
    user: {
      create: async (args) => { createArgs = args; return row; },
      findUnique: async (args) => { getArgs = args; return args.where.id === userId ? row : null; },
      findMany: async (args) => { listArgs = args; return [row]; },
    },
    transaction: { findMany: async (args) => { transactionArgs = args; return []; } },
  };
  const service = new AccountsService(db);
  const created = await service.create('Wallet');
  assert.match(created.token, /^[a-f0-9]{64}$/);
  assert.equal(createArgs.data.tokenHash, sha256(created.token));
  assert.equal(createArgs.select.tokenHash, undefined);
  assert.equal('tokenHash' in created, false);
  assert.equal((await service.get(userId)).id, userId);
  assert.equal(getArgs.select.tokenHash, undefined);
  await assert.rejects(service.get('missing'), httpError(404));
  await service.list(10, 5);
  assert.deepEqual([listArgs.skip, listArgs.take], [10, 5]);
  assert.equal(listArgs.select.tokenHash, undefined);
  await service.transactions(userId, 20, 10);
  assert.deepEqual(transactionArgs.where, { userId });
});

test('account credit is bounded, idempotent and rejects missing accounts and conflicting payloads', async () => {
  let exists = true, canCredit = true, existing = null, writes = 0;
  const tx = {
    $queryRaw: async () => exists ? [{ id: userId }] : [],
    transaction: {
      findUnique: async () => existing,
      create: async ({ data }) => { writes++; existing = { id: 'credit', ...data }; return existing; },
    },
    user: { updateMany: async ({ where, data }) => {
      assert.equal(where.balance.lte, 999999999900n);
      assert.equal(data.balance.increment, 100n);
      return { count: canCredit ? 1 : 0 };
    } },
  };
  const service = new AccountsService({ atomic: (work) => work(tx) });
  const result = await service.credit(userId, 100, 'ref', 'valid-key');
  assert.equal(result.type, 'CREDIT');
  assert.equal((await service.credit(userId, 100, 'ref', 'valid-key')).id, result.id);
  await assert.rejects(service.credit(userId, 101, 'ref', 'valid-key'), httpError(409));
  await assert.rejects(service.credit(userId, 100, 'changed', 'valid-key'), httpError(409));
  assert.equal(writes, 1);
  existing = null;
  canCredit = false;
  await assert.rejects(service.credit(userId, 100, 'ref', 'new-key'), httpError(409));
  exists = false;
  await assert.rejects(service.credit(userId, 100, 'ref', 'new-key'), httpError(404));
});

test('payment lookup scopes ownership and missing payments, missing accounts fail before enqueue', async () => {
  let args;
  const service = new PaymentsService({
    paymentRequest: { findFirst: async (input) => { args = input; return input.where.id === paymentId ? { id: paymentId } : null; } },
    atomic: (work) => work({
      paymentRequest: { findUnique: async () => null },
      user: { findUnique: async () => null },
    }),
  });
  assert.equal((await service.get(paymentId, userId)).id, paymentId);
  assert.deepEqual(args.where, { id: paymentId, userId });
  assert.equal(args.include.transaction, true);
  await service.get(paymentId);
  assert.deepEqual(args.where, { id: paymentId });
  await assert.rejects(service.get('missing'), httpError(404));
  await assert.rejects(service.submit({ userId, amount: 1, reference: 'r', description: 'd' }, 'valid-key'), httpError(404));
  const processor = new PaymentProcessorService({
    atomic: (work) => work({ $queryRaw: async () => [], paymentRequest: { findUnique: async () => null } }),
  });
  await processor.process(job);
  await processor.recordFailure(job, true, 'TECHNICAL_ERROR');
});

test('consumer validates jobs and propagates failed durable bookkeeping', async () => {
  let failure, recordError, calls = 0;
  const recorded = [];
  const consumer = new PaymentConsumerService({
    process: async () => { calls++; if (failure) throw failure; },
    recordFailure: async (...args) => { recorded.push(args); if (recordError) throw recordError; },
  });
  const msg = (data) => ({ content: Buffer.from(data) });
  assert.equal(await consumer.handle(msg('broken-json')), false);
  assert.equal(await consumer.handle(msg('{}')), false);
  assert.equal(calls, 0);
  assert.equal(await consumer.handle(msg(JSON.stringify(job))), true);
  failure = new SimulatedTechnicalError('transient');
  assert.equal(await consumer.handle(msg(JSON.stringify(job))), true);
  assert.deepEqual(recorded.at(-1), [job, true, 'TECHNICAL_ERROR']);
  failure = Error('permanent');
  assert.equal(await consumer.handle(msg(JSON.stringify(job))), true);
  assert.deepEqual(recorded.at(-1), [job, false, 'UNEXPECTED_ERROR']);
  recordError = Error('database unavailable');
  await assert.rejects(consumer.handle(msg(JSON.stringify(job))), /database unavailable/);
});

// A confirm-channel double can exercise ambiguous delivery outcomes without a live broker.
function publisher(mode = 'ok') {
  const channel = new EventEmitter();
  channel.sendToQueue = (queue, body, options, callback) => {
    assert.equal(queue, QUEUE);
    assert.equal(options.persistent, true);
    assert.equal(options.mandatory, true);
    assert.deepEqual(JSON.parse(body), job);
    if (mode === 'return') channel.emit('return', {});
    if (mode !== 'timeout') callback(mode === 'error' ? Error('nack') : undefined);
    return true;
  };
  return channel;
}
test('broker topology, publisher confirmation, negative confirmation, unroutable and timeout', async () => {
  const queues = [];
  await topology({ assertQueue: async (...args) => queues.push(args) });
  assert.deepEqual(queues.map(([name]) => name), [DLQ, QUEUE]);
  assert.equal(queues[1][1].arguments['x-dead-letter-routing-key'], DLQ);
  for (const mode of ['ok', 'error', 'return', 'timeout']) {
    const channel = publisher(mode);
    const promise = publish(channel, job, 'outbox-id');
    if (mode === 'ok') await promise;
    else await assert.rejects(promise, { message: { error: 'nack', return: 'Unroutable job', timeout: 'Publisher confirm timeout' }[mode] });
    assert.equal(channel.listenerCount('return'), 0);
  }
});

test('outbox relay marks only a confirmed job, empty and failed claims never update', async () => {
  let rows = [], marks = 0;
  const service = new OutboxRelayService({ atomic: (work) => work({
    $queryRaw: async () => rows,
    outbox: { update: async ({ where, data }) => { assert.equal(where.id, 'outbox-id'); assert.ok(data.publishedAt instanceof Date); marks++; } },
  }) });
  assert.equal(await service.relay(publisher()), false);
  rows = [{ id: 'outbox-id', payment_id: paymentId, attempt: 1 }];
  await assert.rejects(service.relay(publisher('error')), /nack/);
  assert.equal(marks, 0);
  assert.equal(await service.relay(publisher()), true);
  assert.equal(marks, 1);
});

test('rate limiter uses atomic Lua and readiness fails if either dependency is down', async () => {
  let counter = 0, disconnected = false;
  const rate = Object.create(RateLimitService.prototype);
  rate.redis = {
    eval: async (script, keys, key) => {
      assert.match(script, /INCR/);
      assert.match(script, /EXPIRE/);
      assert.equal(keys, 1);
      assert.equal(key, 'credit:rate:' + userId);
      return ++counter;
    },
    ping: async () => 'PONG',
    disconnect: () => { disconnected = true; },
  };
  assert.equal(await rate.allow(userId, 1), true);
  assert.equal(await rate.allow(userId, 1), false);
  assert.equal(await rate.ping(), 'PONG');
  const health = new HealthController({ $queryRaw: async () => [{ '?column?': 1 }] }, rate);
  assert.deepEqual(health.live(), { status: 'ok' });
  assert.deepEqual(await health.ready(), { status: 'ready' });
  rate.redis.ping = async () => { throw Error('offline'); };
  await assert.rejects(health.ready(), httpError(503));
  rate.onModuleDestroy();
  assert.equal(disconnected, true);
});

test('Prisma unit of work uses bounded READ COMMITTED and reporting parameters remain bound', async () => {
  let options;
  const prisma = Object.create(PrismaService.prototype);
  prisma.$transaction = (work, config) => { options = config; return work({}); };
  assert.equal(await prisma.atomic(async () => 'ok'), 'ok');
  assert.deepEqual(options, { isolationLevel: 'ReadCommitted', maxWait: 5000, timeout: 10000 });
  const calls = [];
  const reports = new ReportsService({ $queryRaw: async (strings, ...values) => { calls.push({ strings, values }); return []; } });
  const from = new Date('2026-01-01T00:00:00Z'), to = new Date('2026-02-01T00:00:00Z');
  for (const period of ['day', 'month', 'year']) {
    await reports.aggregate(period, from, to);
    assert.deepEqual(calls.at(-1).values, [period, from, to]);
  }
  await reports.usage(userId);
  assert.deepEqual(calls.at(-1).values, [userId]);
});
