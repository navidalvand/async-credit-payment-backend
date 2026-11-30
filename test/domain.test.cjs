/**
 * Pure payment-policy tests: failure simulation, retry classification, job shape and deterministic hashing.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { isJob, isTerminal, retryDelay, shouldSimulateFailure, isTechnical, SimulatedTechnicalError } = require('../dist/payments/domain/payment-policy');
// Stable identifiers make probability samples and retry behavior reproducible.
const { sha256 } = require('../dist/common/utils/hash.util');
const id = 'c67a9e85-2aad-4e8d-a5af-a781822d64d1';

test('validates job generation and UUID', () => {
  assert.equal(isJob({ paymentId: id, attempt: 1 }), true);
  for (const v of [null, {}, { paymentId: id, attempt: 0 }, { paymentId: id, attempt: 5 }, { paymentId: 'bad', attempt: 1 }, { paymentId: id, attempt: 1.5 }])
    assert.equal(isJob(v), false);
});

test('bounded exponential retry delays', () => assert.deepEqual([1, 2, 3].map(retryDelay), [1000, 2000, 4000]));

test('simulation is opt-in and forced failure is deterministic', () => {
  assert.equal(shouldSimulateFailure(id, 'FAIL-1', 1n, 1, false), false);
  for (let n = 1; n <= 4; n++)
    assert.equal(shouldSimulateFailure(id, 'fail-1', 1n, n, true), true);
  assert.equal(shouldSimulateFailure(id, 'OK', 1000n, 1, true), false);
});

test('larger amount produces nondecreasing probability over the same sample population', () => {
  let low = 0, high = 0;
  for (let i = 0; i < 1000; i++) {
    low += Number(shouldSimulateFailure(String(i), 'OK', 10000n, 1, true));
    high += Number(shouldSimulateFailure(String(i), 'OK', 100000n, 1, true));
  }
  assert.ok(high > low);
  assert.ok(high > 500 && high < 800);
});

test('only known technical errors are retryable', () => {
  assert.equal(isTechnical(new SimulatedTechnicalError()), true);
  assert.equal(isTechnical({ code: 'P2034' }), true);
  assert.equal(isTechnical({ meta: { code: '40P01' } }), true);
  assert.equal(isTechnical({ code: 'P2002' }), false);
  assert.equal(isTechnical(new Error('unexpected')), false);
});

test('terminal status and hash invariants', () => {
  assert.equal(isTerminal('SUCCEEDED'), true);
  assert.equal(isTerminal('FAILED'), true);
  assert.equal(isTerminal('QUEUED'), false);
  assert.equal(sha256('a').length, 64);
  assert.notEqual(sha256('a'), sha256('b'));
});
