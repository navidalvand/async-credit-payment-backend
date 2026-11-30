import { Prisma } from '@prisma/client';

/** Serialize wallet mutations without blocking foreign-key checks on non-key columns. */
export async function lockUser(tx: Prisma.TransactionClient, id: string) {
  const rows = await tx.$queryRaw<{
    id: string;
  }[]>`
    SELECT id FROM users
    WHERE id=${id}::uuid
    FOR NO KEY UPDATE
  `;
  return rows.length > 0;
}

/** Serialize consumers of one payment, then read the current state under the acquired lock. */
export async function lockPayment(tx: Prisma.TransactionClient, id: string) {
  await tx.$queryRaw`
    SELECT id FROM payment_requests
    WHERE id=${id}::uuid
    FOR UPDATE
  `;
  return tx.paymentRequest.findUnique({ where: { id } });
}
