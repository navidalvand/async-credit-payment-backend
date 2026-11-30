import amqp, { Channel, ConfirmChannel } from 'amqplib';
import { Job } from '../payments/domain/payment-policy';

// Version queue names so incompatible message contracts can be migrated safely.
export const QUEUE = 'credit.payments.v1';

export const DLQ = 'credit.payments.invalid.v1';

/** Durable quorum queues; malformed jobs go to the DLQ and valid jobs can survive redelivery. */
export async function topology(channel: Channel) {
  await channel.assertQueue(DLQ, { durable: true, arguments: { 'x-queue-type': 'quorum' } });
  await channel.assertQueue(QUEUE, {
    durable: true,
    arguments: {
      'x-queue-type': 'quorum',
      'x-delivery-limit': -1,
      'x-dead-letter-exchange': '',
      'x-dead-letter-routing-key': DLQ
    }
  });
}

/** A bounded TCP connection attempt; reconnection is managed by the worker. */
export async function connect(url: string) {
  return amqp.connect(url, { timeout: 5000 });
}

/** Publish persistently and require a broker confirmation. A timeout is ambiguous and may cause a safe duplicate. */
export async function publish(channel: ConfirmChannel, job: Job, id: string) {
  let returned = false;
  // Mandatory publication detects an unroutable job, even if the broker confirms it.
  const onReturn = () => {
    returned = true;
  };
  channel.on('return', onReturn);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      new Promise<void>((resolve, reject) => {
        channel.sendToQueue(
          QUEUE,
          Buffer.from(JSON.stringify(job)),
          {
            persistent: true,
            mandatory: true,
            contentType: 'application/json',
            messageId: id,
          },
          (err) => err ? reject(err) : resolve(),
        );
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Publisher confirm timeout')), 2500);
      })
    ]);
    if (returned)
      throw new Error('Unroutable job');
  } finally {
    if (timer)
      clearTimeout(timer);
    channel.removeListener('return', onReturn);
  }
}
