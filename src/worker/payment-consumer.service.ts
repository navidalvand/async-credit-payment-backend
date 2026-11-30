import { Injectable, Logger } from '@nestjs/common';
import { ConsumeMessage } from 'amqplib';
import { PaymentProcessorService } from '../payments/payment-processor.service';
import { isJob, isTechnical } from '../payments/domain/payment-policy';

/** Validate one delivery and delegate its durable financial outcome to the processor. */
@Injectable()
export class PaymentConsumerService {
  private readonly logger = new Logger(PaymentConsumerService.name);
  constructor(private readonly payments: PaymentProcessorService) {}

  /** Return false for invalid messages (dead-letter); otherwise resolve only after durable processing. */
  async handle(message: ConsumeMessage) {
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
}
