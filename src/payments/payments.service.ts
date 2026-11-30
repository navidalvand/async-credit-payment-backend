import { Injectable, ConflictException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { appendPaymentEvent, enqueuePaymentAttempt } from './payment-persistence';
import { sha256 } from '../common/utils/hash.util';
import { PaymentSubmission } from './interfaces/payment-submission.interface';

/** Accepts requests and retrieves their state. The background processor is responsible for debiting balances. */
@Injectable()
export class PaymentsService {
  constructor(private readonly db: PrismaService) {}

  /** Accept a payment durably. A 202 response means queued, not charged. */
  submit(input: PaymentSubmission, key: string) {
    const { userId, amount, reference, description } = input;
    // The ordered payload hash distinguishes a safe replay from reuse of a key with different intent.
    const requestHash = sha256(JSON.stringify([userId, amount, reference, description]));
    return this.db.atomic(async (tx) => {
      const where = {
        userId_idempotencyKey: { userId, idempotencyKey: key },
      };

      const verifyReplay = (existing: { requestHash: string }) => {
        if (existing.requestHash !== requestHash) {
          throw new ConflictException('Idempotency key payload mismatch');
        }
      };

      // Submission does not mutate the wallet. Distinct requests must be able
      // to queue while another worker debits this account.
      const existing = await tx.paymentRequest.findUnique({ where });
      if (existing) {
        verifyReplay(existing);
        return existing;
      }

      const account = await tx.user.findUnique({
        where: { id: userId },
        select: { id: true },
      });
      if (!account) {
        throw new NotFoundException('User not found');
      }

      // PostgreSQL ON CONFLICT DO NOTHING arbitrates concurrent inserts.
      // Unlike catching a uniqueness error inside a transaction, this leaves
      // the transaction usable and permits a fresh READ COMMITTED snapshot.
      const [payment] = await tx.paymentRequest.createManyAndReturn({
        data: [
          {
            userId,
            amount: BigInt(amount),
            reference,
            description,
            idempotencyKey: key,
            requestHash,
          },
        ],
        skipDuplicates: true,
      });

      if (!payment) {
        // Only the winning insert creates events and an outbox record.
        const winner = await tx.paymentRequest.findUniqueOrThrow({ where });
        verifyReplay(winner);
        return winner;
      }

      // The payment, events and outbox job commit together.
      await appendPaymentEvent(tx, payment.id, 1, 'CREATED');
      await enqueuePaymentAttempt(tx, payment.id, 1);
      return tx.paymentRequest.update({
        where: { id: payment.id },
        data: { status: 'QUEUED' },
      });
    });
  }

  /** Include ordered history and the debit, restricting ordinary users to their own payments. */
  async get(id: string, userId?: string) {
    const p = await this.db.paymentRequest.findFirst({
      where: { id, ...(userId ? { userId } : {}) },
      include: {
        events: { orderBy: { id: 'asc' } },
        transaction: true,
      }
    });
    if (!p)
      throw new NotFoundException('Payment not found');
    return p;
  }
}
