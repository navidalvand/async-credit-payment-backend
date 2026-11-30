import { Injectable, ConflictException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { appendPaymentEvent, enqueuePaymentAttempt } from './payment-persistence';
import { lockUser } from '../database/row-locks';
import { sha256 } from '../common/utils/hash.util';
import { PaymentSubmission } from './interfaces/payment-submission.interface';

@Injectable()
export class PaymentsService {
  constructor(private readonly db: PrismaService) { }
  /** Accept a payment durably. A 202 response means queued, not charged. */
  submit(input: PaymentSubmission, key: string) {
    const { userId, amount, reference, description } = input;
    // The ordered payload hash distinguishes a safe replay from reuse of a key with different intent.
    const requestHash = sha256(JSON.stringify([userId, amount, reference, description]));
    return this.db.atomic(async (tx) => {
      // Serialize submissions for this account; the unique constraint is the final idempotency guard.
      if (!await lockUser(tx, userId))
        throw new NotFoundException('User not found');
      const existing = await tx.paymentRequest.findUnique({ where: { userId_idempotencyKey: { userId, idempotencyKey: key } } });
      if (existing) {
        if (existing.requestHash !== requestHash)
          throw new ConflictException('Idempotency key payload mismatch');
        return existing;
      }
      // The record, events and outbox job either all commit or all disappear on rollback.
      const p = await tx.paymentRequest.create({
        data: {
          userId,
          amount: BigInt(amount),
          reference,
          description,
          idempotencyKey: key,
          requestHash
        }
      });
      await appendPaymentEvent(tx, p.id, 1, 'CREATED');
      await enqueuePaymentAttempt(tx, p.id, 1);
      return tx.paymentRequest.update({ where: { id: p.id }, data: { status: 'QUEUED' } });
    });
  }

  /** Include ordered history and the debit, restricting ordinary users to their own payments. */
  async get(id: string, userId?: string) {
    const p = await this.db.paymentRequest.findFirst({
      where: { id, ...(userId ? { userId } : {}) },
      include: { events: { orderBy: { id: 'asc' } }, transaction: true }
    });
    if (!p)
      throw new NotFoundException('Payment not found');
    return p;
  }
}
