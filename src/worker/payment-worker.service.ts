import { Injectable, Logger } from '@nestjs/common';
import { required } from '../config/environment';
import { connect, topology, QUEUE } from './rabbitmq.transport';
import { OutboxRelayService } from './outbox-relay.service';
import { PaymentConsumerService } from './payment-consumer.service';

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** Manage the broker session, delivery concurrency, outbox polling and graceful shutdown. */
@Injectable()
export class PaymentWorkerService {
  private readonly logger = new Logger(PaymentWorkerService.name);
  private stopping = false;
  private stopSession?: () => void;
  constructor(
    private readonly outbox: OutboxRelayService,
    private readonly consumer: PaymentConsumerService,
  ) {}
  /** Interrupt the session so shutdown can cancel the consumer and wait for active deliveries. */
  stop() {
    this.stopping = true;
    this.stopSession?.();
  }

  /** Reconnect on broker failure and drain in-flight deliveries on shutdown. */
  async run() {
    while (!this.stopping) {
      let connection: Awaited<ReturnType<typeof connect>> | undefined;
      let consumer: Awaited<ReturnType<Awaited<ReturnType<typeof connect>>['createChannel']>> | undefined;
      let consumerTag: string | undefined;
      // Track in-flight handlers so shutdown cannot close their broker channel early.
      const active = new Set<Promise<void>>();
      // The same signal interrupts polling on shutdown, cancellation or broker loss.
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
              if (await this.consumer.handle(msg)) {
                channel.ack(msg);
              } else {
                channel.reject(msg, false);
              }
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
          const sent = await this.outbox.relay(publisher);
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
