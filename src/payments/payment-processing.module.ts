import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { PaymentProcessorService } from './payment-processor.service';

// The worker imports only payment execution, not customer-facing HTTP controllers.
@Module({
  imports: [DatabaseModule],
  providers: [PaymentProcessorService],
  exports: [PaymentProcessorService],
})
export class PaymentProcessingModule {}
