import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { PaymentProcessingModule } from '../payments/payment-processing.module';
import { OutboxRelayService } from './outbox-relay.service';
import { PaymentConsumerService } from './payment-consumer.service';
import { PaymentWorkerService } from './payment-worker.service';

/** Background composition root. Do not initialize HTTP routes, auth or Redis here. */
@Module({
  imports: [DatabaseModule, PaymentProcessingModule],
  providers: [OutboxRelayService, PaymentConsumerService, PaymentWorkerService],
})
export class WorkerModule {}
