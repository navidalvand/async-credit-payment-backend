import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  Headers,
  HttpCode,
  ParseUUIDPipe,
} from '@nestjs/common';
import { Actor } from '../auth/decorators/actor.decorator';
import { Identity } from '../auth/interfaces/authenticated-request.interface';
import { requireOwnership } from '../auth/utils/ownership.util';
import { requireIdempotencyKey } from '../common/utils/idempotency-key.util';
import { PaymentsService } from './payments.service';
import { CreatePaymentDto } from './dto/create-payment.dto';

/** Customer-facing endpoints. Authorization is enforced here and in the global guard. */
@Controller('v1')
export class PaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  // Acknowledge durable acceptance; the worker owns the final payment outcome.
  @Post('payments')
  @HttpCode(202)
  submit(
    @Body() body: CreatePaymentDto,
    @Headers('idempotency-key') k: string,
    @Actor() actor: Identity,
  ) {
    requireOwnership(actor, body.userId);
    return this.payments.submit(body, requireIdempotencyKey(k));
  }
  // The service scopes this lookup to the authenticated user to avoid revealing another payment.
  @Get('payments/:id')
  get(
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
    @Actor() actor: Identity,
  ) {
    return this.payments.get(id, actor.role === 'user' ? actor.userId : undefined);
  }
}
