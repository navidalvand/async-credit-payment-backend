import { Injectable, ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Database, lockUser, lockPayment } from '../infrastructure/database';
import {
  Job,
  sha256,
  isTerminal,
  MAX_ATTEMPTS,
  retryDelay,
  shouldSimulateFailure,
  SimulatedTechnicalError,
} from '../domain/payment';
type Submission = {
  userId: string;
  amount: number;
  reference: string;
  description: string;
};

/** Append audit history using the caller's transaction; never commit an event separately from its state change. */
async function event(tx: Prisma.TransactionClient, paymentId: string, attempt: number, type: string, reason?: string) {
  await tx.paymentEvent.create({ data: { paymentId, attempt, type, reason } });
}

/** Schedule one durable outbox job per payment attempt, including the corresponding audit event. */
async function enqueue(tx: Prisma.TransactionClient, paymentId: string, attempt: number, availableAt = new Date()) {
  await tx.outbox.create({ data: { paymentId, attempt, availableAt } });
  await event(tx, paymentId, attempt, 'QUEUED');
}
@Injectable()
export class Payments {
  constructor(private readonly db: Database) { }
  /** Accept a payment durably. A 202 response means queued, not charged. */
  submit(input: Submission, key: string) {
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
      await event(tx, p.id, 1, 'CREATED');
      await enqueue(tx, p.id, 1);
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

  /** Consume at-least-once deliveries with an exactly-once financial effect under database ACID guarantees. */
  async process(job: Job) {
    await this.db.atomic(async (tx) => {
      // Lock the payment before inspecting its status or generation. A redelivery cannot debit twice.
      const p = await lockPayment(tx, job.paymentId);
      if (!p || isTerminal(p.status) || p.attempt !== job.attempt)
        return;
      await tx.paymentRequest.update({ where: { id: p.id }, data: { status: 'PROCESSING' } });
      await event(tx, p.id, p.attempt, 'PROCESSING_STARTED');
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
        await event(tx, p.id, p.attempt, 'FAILED', 'INSUFFICIENT_FUNDS');
        return;
      }
      // Inject a technical error after the tentative debit to exercise transaction rollback.
      if (shouldSimulateFailure(p.id, p.reference, p.amount, p.attempt, process.env.SIMULATE_FAILURES === 'true'))
        throw new SimulatedTechnicalError('Simulated transient error');
      // Keep the balance mutation, unique debit, final status and event in one transaction.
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
      await event(tx, p.id, p.attempt, 'SUCCEEDED');
    });
  }

  /** Persist retry bookkeeping only after the failed financial transaction has rolled back. */
  async recordFailure(job: Job, retryable: boolean, reason: string) {
    await this.db.atomic(async (tx) => {
      const p = await lockPayment(tx, job.paymentId);
      if (!p || isTerminal(p.status) || p.attempt !== job.attempt)
        return;
      // Original transaction rolled back; record its attempted execution durably here.
      await event(tx, p.id, p.attempt, 'PROCESSING_STARTED', 'ATTEMPT_ROLLED_BACK_OR_INTERRUPTED');
      await event(tx, p.id, p.attempt, 'ATTEMPT_ERROR', reason);
      // Advance the generation and persist its due time in the same commit, never via an in-memory timer.
      if (retryable && p.attempt < MAX_ATTEMPTS) {
        const next = p.attempt + 1;
        await event(tx, p.id, p.attempt, 'RETRY_TRIGGERED', reason);
        await tx.paymentRequest.update({ where: { id: p.id }, data: { status: 'QUEUED', attempt: next } });
        await enqueue(tx, p.id, next, new Date(Date.now() + retryDelay(p.attempt)));
      } else {
        const failureReason = retryable ? 'TECHNICAL_RETRIES_EXHAUSTED' : 'UNEXPECTED_ERROR';
        await tx.paymentRequest.update({ where: { id: p.id }, data: { status: 'FAILED', failureReason } });
        await event(tx, p.id, p.attempt, 'FAILED', failureReason);
      }
    });
  }
}
