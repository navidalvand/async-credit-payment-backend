import { Controller, Get, Param, ParseUUIDPipe } from '@nestjs/common';
import { Actor } from '../auth/decorators/actor.decorator';
import { Identity } from '../auth/interfaces/authenticated-request.interface';
import { requireOwnership } from '../auth/utils/ownership.util';
import { AccountsService } from './accounts.service';

/** Customer balance lookup; the guard supplies a verified identity. */
@Controller('v1')
export class AccountsController {
  constructor(private readonly accounts: AccountsService) {}

  @Get('users/:id/balance')
  balance(
    @Param('id', new ParseUUIDPipe({ version: '4' }))
    id: string,
    @Actor()
    actor: Identity) {
    requireOwnership(actor, id);
    return this.accounts.get(id);
  }
}
