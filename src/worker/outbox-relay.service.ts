import { Injectable } from '@nestjs/common';
import { ConfirmChannel } from 'amqplib';
import { PrismaService } from '../database/prisma.service';
import { publish } from './rabbitmq.transport';

/** Bridge committed database outbox records to RabbitMQ with publisher confirmations. */
@Injectable()
export class OutboxRelayService {
  constructor(private readonly db: PrismaService) {}

  /** Claim one due outbox row without blocking other relay replicas. */
  async relay(channel: ConfirmChannel) {
    return this.db.atomic(async (tx) => {
      // Hold the row lock until broker confirmation and the published marker commit.
      const rows = await tx.$queryRaw<{
        id: string;
        payment_id: string;
        attempt: number;
      }[]>`
        SELECT id, payment_id, attempt
        FROM outbox
        WHERE published_at IS NULL AND available_at <= NOW()
        ORDER BY available_at, id
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      `;
      const row = rows[0];
      if (!row)
        return false;
      await publish(
        channel,
        { paymentId: row.payment_id, attempt: row.attempt },
        row.id,
      );
      // A crash before this commit can cause another publish; the consumer is deliberately idempotent.
      await tx.outbox.update({ where: { id: row.id }, data: { publishedAt: new Date() } });
      return true;
    });
  }
}
