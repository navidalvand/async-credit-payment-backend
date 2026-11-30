/**
 * Shared HTTP test client. Keep status assertions and bounded polling consistent across integration suites.
 */

const assert = require('node:assert/strict');

const base = process.env.API_URL || 'http://localhost:3000';
const admin = process.env.ADMIN_TOKEN;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Return the actual response; callers decide which HTTP status is expected. */
async function request(
  path,
  { method = 'GET', token = admin, body, key, origin = base } = {},
) {
  const headers = {};
  if (token) headers.Authorization = 'Bearer ' + token;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (key !== undefined) headers['Idempotency-Key'] = key;
  const response = await fetch(origin + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  const raw = await response.text();
  const data = (response.headers.get('content-type') || '').includes('application/json')
    ? JSON.parse(raw) : raw;
  return { status: response.status, data, headers: response.headers };
}

async function expectStatus(path, options, status) {
  const result = await request(path, options);
  assert.equal(result.status, status, (options?.method || 'GET') + ' ' + path);
  return result.data;
}

/** Poll asynchronous work with a deadline rather than a fixed arbitrary sleep. */
async function waitFor(
  probe,
  { timeout = 120000, interval = 250, description = 'condition' } = {},
) {
  const deadline = Date.now() + timeout;
  do {
    const value = await probe();
    if (value) return value;
    await sleep(interval);
  } while (Date.now() < deadline);
  throw new Error('Timed out waiting for ' + description);
}

module.exports = { base, admin, request, expectStatus, sleep, waitFor };
