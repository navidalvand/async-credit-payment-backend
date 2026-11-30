import { Prisma } from '@prisma/client';

/** Append audit history using the caller's transaction; never commit an event separately from its state change. */
export async function appendPaymentEvent(
  tx: Prisma.TransactionClient,
  paymentId: string,
  attempt: number,
  type: string,
  reason?: string,
) {
  await tx.paymentEvent.create({ data: { paymentId, attempt, type, reason } });
}

/** Schedule one durable outbox job per payment attempt, including the corresponding audit event. */
export async function enqueuePaymentAttempt(
  tx: Prisma.TransactionClient,
  paymentId: string,
  attempt: number,
  availableAt = new Date(),
) {
  await tx.outbox.create({ data: { paymentId, attempt, availableAt } });
  await appendPaymentEvent(tx, paymentId, attempt, 'QUEUED');
}
