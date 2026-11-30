// Run stage submit with workers stopped, then verify after workers restart.
const assert = require('node:assert/strict');
const { PrismaClient } = require('@prisma/client');
const { randomUUID } = require('node:crypto');
// This script runs in two processes; the database preserves the job between stages.
const db = new PrismaClient();
const base = process.env.API_URL || 'http://gateway:8080';
const tag = 'recovery-' + (process.env.RECOVERY_TAG || 'ci');

async function call(path, method = 'GET', body, key) {
  const h = { Authorization: `Bearer ${process.env.ADMIN_TOKEN}` };
  if (body)
    h['Content-Type'] = 'application/json';
  if (key)
    h['Idempotency-Key'] = key;
  const r = await fetch(base + path, {
    method,
    headers: h,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000)
  });
  assert.ok(r.ok, `${r.status} ${path}`);
  return r.json();
}
// Submit while workers are stopped, then verify the persisted outbox job after restart.

async function main() {
  if (process.argv[2] === 'submit') {
    const u = await call('/v1/admin/users', 'POST', { name: tag });
    await call(`/v1/admin/users/${u.id}/credits`, 'POST', { amount: 200, reference: 'recovery-credit' }, randomUUID());
    const p = await call('/v1/payments', 'POST', { userId: u.id, amount: 200, reference: tag, description: 'Recovery test' }, randomUUID());
    assert.equal(p.status, 'QUEUED');
    const out = await db.outbox.findFirstOrThrow({ where: { paymentId: p.id } });
    assert.equal(out.publishedAt, null);
    console.log('Durable unpublished job:', p.id);
  } else if (process.argv[2] === 'verify') {
    const p = await db.paymentRequest.findFirstOrThrow({ where: { reference: tag }, orderBy: { createdAt: 'desc' } });
    let row;
    for (let i = 0; i < 150; i++) {
      row = await db.paymentRequest.findUniqueOrThrow({ where: { id: p.id } });
      if (row.status === 'SUCCEEDED')
        break;
      await new Promise(r => setTimeout(r, 200));
    }
    assert.equal(row.status, 'SUCCEEDED');
    assert.equal(await db.transaction.count({ where: { paymentId: p.id } }), 1);
    assert.equal((await db.user.findUniqueOrThrow({ where: { id: p.userId } })).balance, 0n);
    console.log('Recovered payment:', p.id);
  } else
    throw Error('Expected submit or verify');
}
main().catch(e => {
  console.error(e);
  process.exitCode = 1;
}).finally(() => db.$disconnect());
