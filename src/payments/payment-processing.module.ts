import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { PaymentProcessorService } from './payment-processor.service';

// The worker imports only payment execution, not customer-facing HTTP controllers.
/** Worker-only payment execution. The HTTP application never needs to start a consumer. */
@Module({
  imports: [DatabaseModule],
  providers: [PaymentProcessorService],
  exports: [PaymentProcessorService],
})
export class PaymentProcessingModule {}
