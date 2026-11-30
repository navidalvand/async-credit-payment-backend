import { Injectable } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { appendPaymentEvent, enqueuePaymentAttempt } from './payment-persistence';
import { lockPayment } from '../database/row-locks';
import {
  Job,
  isTerminal,
  MAX_ATTEMPTS,
  retryDelay,
  shouldSimulateFailure,
  SimulatedTechnicalError,
} from './domain/payment-policy';

/** Owns the debit transaction and durable attempt transitions; it never acknowledges broker messages. */
@Injectable()
export class PaymentProcessorService {
  constructor(private readonly db: PrismaService) {}

  /** Consume at-least-once deliveries with an exactly-once financial effect under database ACID guarantees. */
  async process(job: Job) {
    await this.db.atomic(async (tx) => {
      // Lock the payment before inspecting its status or generation. A redelivery cannot debit twice.
      const p = await lockPayment(tx, job.paymentId);
      if (!p || isTerminal(p.status) || p.attempt !== job.attempt) {
        return;
      }
      await tx.paymentRequest.update({ where: { id: p.id }, data: { status: 'PROCESSING' } });
      await appendPaymentEvent(tx, p.id, p.attempt, 'PROCESSING_STARTED');
      // A conditional UPDATE is evaluated against the current locked row by PostgreSQL.
      const debit = await tx.user.updateMany({
        where: { id: p.userId, balance: { gte: p.amount } },
        data: { balance: { decrement: p.amount } }
      });
      if (!debit.count) {
        await tx.paymentRequest.update({
          where: { id: p.id },
          data: { status: 'FAILED', failureReason: 'INSUFFICIENT_FUNDS' }
        });
        await appendPaymentEvent(tx, p.id, p.attempt, 'FAILED', 'INSUFFICIENT_FUNDS');
        return;
      }
      // Inject a technical error after the tentative debit to exercise transaction rollback.
      if (shouldSimulateFailure(
        p.id,
        p.reference,
        p.amount,
        p.attempt,
        process.env.SIMULATE_FAILURES === 'true',
      )) {
        throw new SimulatedTechnicalError('Simulated transient error');
      }
      // Keep the balance mutation, unique debit, final status and audit event in one transaction.
      await tx.transaction.create({
        data: {
          userId: p.userId,
          paymentId: p.id,
          amount: p.amount,
          reference: p.reference,
          type: 'DEBIT'
        }
      });
      await tx.paymentRequest.update({ where: { id: p.id }, data: { status: 'SUCCEEDED' } });
      await appendPaymentEvent(tx, p.id, p.attempt, 'SUCCEEDED');
    });
  }

  /** Persist retry bookkeeping only after the failed financial transaction has rolled back. */
  async recordFailure(job: Job, retryable: boolean, reason: string) {
    await this.db.atomic(async (tx) => {
      const p = await lockPayment(tx, job.paymentId);
      if (!p || isTerminal(p.status) || p.attempt !== job.attempt) {
        return;
      }
      // Original transaction rolled back; record its attempted execution durably here.
      await appendPaymentEvent(tx, p.id, p.attempt, 'PROCESSING_STARTED', 'ATTEMPT_ROLLED_BACK_OR_INTERRUPTED');
      await appendPaymentEvent(tx, p.id, p.attempt, 'ATTEMPT_ERROR', reason);
      // Advance the generation and persist its due time in the same commit, never via an in-memory timer.
      if (retryable && p.attempt < MAX_ATTEMPTS) {
        const next = p.attempt + 1;
        await appendPaymentEvent(tx, p.id, p.attempt, 'RETRY_TRIGGERED', reason);
        await tx.paymentRequest.update({ where: { id: p.id }, data: { status: 'QUEUED', attempt: next } });
        await enqueuePaymentAttempt(
          tx,
          p.id,
          next,
          new Date(Date.now() + retryDelay(p.attempt)),
        );
      } else {
        const failureReason = retryable ? 'TECHNICAL_RETRIES_EXHAUSTED' : 'UNEXPECTED_ERROR';
        await tx.paymentRequest.update({ where: { id: p.id }, data: { status: 'FAILED', failureReason } });
        await appendPaymentEvent(tx, p.id, p.attempt, 'FAILED', failureReason);
      }
    });
  }
}
