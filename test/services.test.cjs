/**
 * Transactional service unit tests. Doubles model commit/rollback; real locking is exercised by integration and pressure tests.
 */

require("reflect-metadata");
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PaymentsService } = require('../dist/payments/payments.service');
const { PaymentProcessorService } = require('../dist/payments/payment-processor.service');
const { sha256 } = require('../dist/common/utils/hash.util');
const { SimulatedTechnicalError } = require('../dist/payments/domain/payment-policy');

const userId = 'c67a9e85-2aad-4e8d-a5af-a781822d64d1';
const paymentId = 'a67a9e85-2aad-4e8d-a5af-a781822d64d1';
const job = { paymentId, attempt: 1 };
const input = { userId, amount: 100, reference: 'invoice', description: 'test' };

// A transaction double exercises service orchestration and rollback. It is not a
// substitute for the real PostgreSQL locking and contention tests in e2e.test.cjs.
function database({ balance = 1000n, payment = null } = {}) {
  let state = { balance, payment, events: [], outbox: [], ledger: [] };
  const calls = [];
  const db = {
    async atomic(work) {
      const draft = structuredClone(state);
      const tx = {
        $queryRaw: async () => { calls.push('lock'); return [{ id: userId }]; },
        paymentRequest: {
          findUnique: async () => draft.payment,
          createManyAndReturn: async ({ data, skipDuplicates }) => {
            assert.equal(skipDuplicates, true);
            draft.payment = { ...data[0], id: paymentId, status: 'PENDING', attempt: 1 };
            return [draft.payment];
          },
          update: async ({ data }) => { Object.assign(draft.payment, data); return draft.payment; },
        },
        paymentEvent: { create: async ({ data }) => draft.events.push(data) },
        outbox: { create: async ({ data }) => draft.outbox.push(data) },
        user: {
          findUnique: async () => ({ id: userId }),
          updateMany: async ({ where, data }) => {
            calls.push('debit');
            if (draft.balance < where.balance.gte) return { count: 0 };
            draft.balance -= data.balance.decrement;
            return { count: 1 };
          },
        },
        transaction: { create: async ({ data }) => draft.ledger.push(data) },
      };
      // Publish the draft only after the callback succeeds; a thrown error rolls it back.
      const result = await work(tx);
      state = draft;
      return result;
    },
  };
  return { db, calls, state: () => state };
}
function queued(overrides = {}) {
  return { id: paymentId, userId, amount: 100n, reference: 'invoice', status: 'QUEUED', attempt: 1, ...overrides };
}

test('submission persists payment, audit history and outbox in one unit of work', async () => {
  const f = database();
  const result = await new PaymentsService(f.db).submit(input, 'test-key');
  assert.equal(result.status, 'QUEUED');
  assert.equal(result.requestHash, sha256(JSON.stringify([userId, 100, 'invoice', 'test'])));
  assert.deepEqual(f.state().events.map((e) => e.type), ['CREATED', 'QUEUED']);
  assert.equal(f.state().outbox.length, 1);
  assert.equal(f.state().balance, 1000n);
});

test('idempotent submission replays without another outbox and rejects a different payload', async () => {
  const f = database();
  const service = new PaymentsService(f.db);
  const first = await service.submit(input, 'test-key');
  assert.equal((await service.submit(input, 'test-key')).id, first.id);
  await assert.rejects(service.submit({ ...input, amount: 101 }, 'test-key'), /Idempotency key payload mismatch/);
  assert.equal(f.state().outbox.length, 1);
});

test('processor records a successful debit and ignores repeated or stale generations', async () => {
  const f = database({ payment: queued() });
  const service = new PaymentProcessorService(f.db);
  await service.process({ ...job, attempt: 2 });
  assert.equal(f.state().balance, 1000n);
  await service.process(job);
  await service.process(job);
  assert.equal(f.state().balance, 900n);
  assert.equal(f.state().payment.status, 'SUCCEEDED');
  assert.equal(f.state().ledger.length, 1);
  assert.deepEqual(f.state().events.map((e) => e.type), ['PROCESSING_STARTED', 'SUCCEEDED']);
  assert.equal(f.calls.filter((c) => c === 'debit').length, 1);
});

test('insufficient funds fails without a debit or retry', async () => {
  const f = database({ balance: 99n, payment: queued() });
  await new PaymentProcessorService(f.db).process(job);
  assert.equal(f.state().balance, 99n);
  assert.equal(f.state().payment.failureReason, 'INSUFFICIENT_FUNDS');
  assert.equal(f.state().ledger.length, 0);
  assert.equal(f.state().outbox.length, 0);
});

test('simulated technical failure rolls back; next attempt is scheduled durably', async () => {
  const previous = process.env.SIMULATE_FAILURES;
  process.env.SIMULATE_FAILURES = 'true';
  try {
    const f = database({ payment: queued({ reference: 'FAIL-test' }) });
    const service = new PaymentProcessorService(f.db);
    await assert.rejects(service.process(job), SimulatedTechnicalError);
    assert.equal(f.state().balance, 1000n);
    assert.equal(f.state().events.length, 0);
    const before = Date.now();
    await service.recordFailure(job, true, 'TECHNICAL_ERROR');
    assert.equal(f.state().payment.attempt, 2);
    assert.equal(f.state().outbox[0].attempt, 2);
    assert.ok(+f.state().outbox[0].availableAt >= before + 1000);
    await service.recordFailure(job, true, 'TECHNICAL_ERROR');
    assert.equal(f.state().outbox.length, 1);
  } finally {
    if (previous === undefined) delete process.env.SIMULATE_FAILURES;
    else process.env.SIMULATE_FAILURES = previous;
  }
});

test('retry exhaustion and unexpected errors are terminal', async () => {
  for (const [attempt, retryable, reason] of [[4, true, 'TECHNICAL_RETRIES_EXHAUSTED'], [1, false, 'UNEXPECTED_ERROR']]) {
    const f = database({ payment: queued({ attempt }) });
    await new PaymentProcessorService(f.db).recordFailure({ paymentId, attempt }, retryable, 'test');
    assert.equal(f.state().payment.status, 'FAILED');
    assert.equal(f.state().payment.failureReason, reason);
    assert.equal(f.state().outbox.length, 0);
  }
});


test('a concurrent submission winner is returned without duplicate audit or outbox writes', async () => {
  const requestHash = sha256(JSON.stringify([userId, 100, 'invoice', 'test']));
  const winner = { ...queued(), requestHash };
  let lookups = 0;
  let accountLocks = 0;

  const service = new PaymentsService({
    atomic: (work) => work({
      $queryRaw: async () => {
        accountLocks++;
        throw Error('Submission must not lock the wallet');
      },
      user: { findUnique: async () => ({ id: userId }) },
      paymentRequest: {
        findUnique: async () => null,
        createManyAndReturn: async ({ skipDuplicates }) => {
          assert.equal(skipDuplicates, true);
          return [];
        },
        findUniqueOrThrow: async ({ where }) => {
          lookups++;
          assert.deepEqual(where.userId_idempotencyKey, {
            userId,
            idempotencyKey: 'same-key',
          });
          return winner;
        },
      },
    }),
  });

  assert.equal((await service.submit(input, 'same-key')).id, paymentId);
  await assert.rejects(
    service.submit({ ...input, amount: 101 }, 'same-key'),
    /Idempotency key payload mismatch/,
  );
  assert.equal(lookups, 2);
  assert.equal(accountLocks, 0);
});
