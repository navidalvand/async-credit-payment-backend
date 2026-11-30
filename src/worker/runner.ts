import { Injectable, Logger } from '@nestjs/common';
import { ConfirmChannel, ConsumeMessage } from 'amqplib';
import { Database } from '../infrastructure/database';
import { Payments } from '../application/payments';
import { isJob, isTechnical } from '../domain/payment';
import { required } from '../infrastructure/config';
import { connect, topology, publish, QUEUE } from './broker';

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
@Injectable()
export class Runner {
  private readonly logger = new Logger(Runner.name);
  private stopping = false;
  private stopSession?: () => void;
  constructor(private readonly db: Database, private readonly payments: Payments) { }
  /** Interrupt the session so shutdown can cancel the consumer and wait for active deliveries. */
  stop() {
    this.stopping = true;
    this.stopSession?.();
  }

  /** Claim one due outbox row without blocking other relay replicas. */
  private async relay(channel: ConfirmChannel) {
    return this.db.atomic(async (tx) => {
      // Hold the row lock until broker confirmation and the published marker commit.
      const rows = await tx.$queryRaw<{
        id: string;
        payment_id: string;
        attempt: number;
      }[]> `SELECT id,payment_id,attempt FROM outbox WHERE published_at IS NULL AND available_at <= NOW() ORDER BY available_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`;
      const row = rows[0];
      if (!row)
        return false;
      await publish(channel, { paymentId: row.payment_id, attempt: row.attempt }, row.id);
      // A crash before this commit can cause another publish; the consumer is deliberately idempotent.
      await tx.outbox.update({ where: { id: row.id }, data: { publishedAt: new Date() } });
      return true;
    });
  }

  /** Return false for invalid messages (dead-letter); otherwise resolve only after durable processing. */
  private async handle(message: ConsumeMessage) {
    let job: unknown;
    try {
      job = JSON.parse(message.content.toString());
    } catch {
      return false;
    }
    if (!isJob(job))
      return false;
    try {
      await this.payments.process(job);
    } catch (error) {
      const retryable = isTechnical(error);
      this.logger.warn(`Payment ${job.paymentId} attempt ${job.attempt} failed; retryable=${retryable}`);
      await this.payments.recordFailure(job, retryable, retryable ? 'TECHNICAL_ERROR' : 'UNEXPECTED_ERROR');
    }
    return true;
  }

  /** Reconnect on broker failure and drain in-flight deliveries on shutdown. */
  async run() {
    while (!this.stopping) {
      let connection: Awaited<ReturnType<typeof connect>> | undefined;
      let consumer: Awaited<ReturnType<Awaited<ReturnType<typeof connect>>['createChannel']>> | undefined;
      let consumerTag: string | undefined;
      const active = new Set<Promise<void>>();
      let ended = false;
      let signal!: () => void;
      const end = new Promise<void>(resolve => {
        signal = () => {
          ended = true;
          resolve();
        };
      });
      this.stopSession = signal;
      try {
        connection = await connect(required('AMQP_URL'));
        connection.on('error', signal);
        connection.on('close', signal);
        // Separate publisher confirms from consumer acknowledgements to isolate channel failures.
        const publisher = await connection.createConfirmChannel();
        publisher.on('error', signal);
        publisher.on('close', signal);
        consumer = await connection.createChannel();
        consumer.on('error', signal);
        consumer.on('close', signal);
        await topology(publisher);
        await topology(consumer);
        // Bound unacknowledged deliveries per replica; tune with the database pool.
        await consumer.prefetch(16);
        const channel = consumer;
        const subscription = await channel.consume(QUEUE, msg => {
          if (!msg) {
            signal();
            return;
          }
          const task = (async () => {
            try {
              // ACK only after the debit or failure/retry record is durable.
              if (await this.handle(msg))
                channel.ack(msg);
              else
                channel.reject(msg, false);
            } catch {
              // If failure bookkeeping cannot commit, leave delivery retryable.
              await sleep(1000);
              try {
                channel.nack(msg, false, true);
              } catch {
                signal();
              }
            }
          })();
          active.add(task);
          void task.finally(() => active.delete(task));
        }, { noAck: false });
        consumerTag = subscription.consumerTag;
        this.logger.log('Worker connected');
        // Poll due outbox jobs; yield briefly when no job is available.
        while (!ended && !this.stopping) {
          const sent = await this.relay(publisher);
          if (!sent)
            await Promise.race([sleep(150), end]);
        }
      } catch {
        this.logger.warn('Worker session interrupted; reconnecting');
      } finally {
        if (consumer && consumerTag) {
          try {
            await consumer.cancel(consumerTag);
          } catch { /* connection lost */ }
        }
        // Let transactions finish before closing the connection; unacked messages can be redelivered.
        await Promise.allSettled([...active]);
        if (connection) {
          try {
            await connection.close();
          } catch { /* already closed */ }
        }
        this.stopSession = undefined;
      }
      if (!this.stopping)
        await sleep(1000);
    }
  }
}
