/**
 * Run each fault scenario only on the disposable stack. The workflow controls the actual dependency outages.
 */

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { resolve4 } = require('node:dns/promises');
const { isIP } = require('node:net');
const { request, expectStatus, waitFor } = require('./support/http.cjs');

async function main() {
  const mode = process.argv[2];
  if (mode === 'redis-down') {
    // Liveness must stay up while readiness and authenticated requests fail closed.
    await expectStatus('/health/live', { token: null }, 200);
    await expectStatus('/health/ready', { token: null }, 503);
    await expectStatus('/v1/admin/users', {}, 503);
  } else if (mode === 'postgres-down') {
    await expectStatus('/health/live', { token: null }, 200);
    await expectStatus('/health/ready', { token: null }, 503);
  } else if (mode === 'ready') {
    await waitFor(async () => {
      try { return (await request('/health/ready', { token: null })).status === 200; }
      catch { return false; }
    }, { description: 'API dependency recovery' });
    await expectStatus('/v1/admin/users', {}, 200);
  } else if (mode === 'throttle') {
    // Use a fresh identity and the internal API service to isolate Redis from ingress throttling.
    const u = await expectStatus('/v1/admin/users', { method: 'POST', body: { name: 'rate-' + randomUUID() } }, 201);
    // CI provides the actual container IPs; DNS can return only one answer.
    // Direct requests prove the Redis budget is shared across distinct processes.
    const configured = process.env.API_REPLICA_HOSTS;
    const candidates = configured ? configured.trim().split(/\s+/) : await resolve4('api');
    const addresses = [...new Set(candidates)];
    assert.ok(addresses.every((address) => isIP(address) === 4), 'Expected IPv4 replica addresses');
    assert.ok(addresses.length >= 2, 'at least two API replicas must be present');
    const route = '/v1/users/' + u.id + '/balance';
    const start = Date.now();
    const statuses = [];
    for (let offset = 0; offset < 601; offset += 25) {
      const wave = Array.from({ length: Math.min(25, 601 - offset) }, (_, i) => {
        const address = addresses[(offset + i) % addresses.length];
        return request(route, {
          token: u.token,
          origin: 'http://' + address + ':3000',
        });
      });
      statuses.push(...(await Promise.all(wave)).map((r) => r.status));
    }
    assert.ok(Date.now() - start < 60000, 'Requests must fit one Redis window');
    assert.equal(statuses.filter((s) => s === 200).length, 600);
    assert.equal(statuses.filter((s) => s === 429).length, 1);

    // Production ingress must shed overload, not return server errors.
    const burst = await Promise.all(Array.from({ length: 600 }, () => request('/health/live', { token: null })));
    assert.ok(burst.some((r) => r.status === 200));
    assert.ok(burst.some((r) => r.status === 429));
    assert.ok(burst.every((r) => [200, 429].includes(r.status)));
  } else {
    throw new Error('Expected redis-down, postgres-down, ready or throttle');
  }
  console.log('Fault/security scenario passed:', mode);
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
