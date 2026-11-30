import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  Query,
  Headers,
  HttpCode,
  ParseUUIDPipe,
} from '@nestjs/common';
import { Access } from '../auth/decorators/access.decorator';
import { requireIdempotencyKey } from '../common/utils/idempotency-key.util';
import { AccountsService } from './accounts.service';
import { CreateAccountDto } from './dto/create-account.dto';
import { CreditAccountDto } from './dto/credit-account.dto';
import { PaginationDto } from '../common/dto/pagination.dto';

/** Privileged account management; no direct balance mutation from the controller. */
@Controller('v1/admin')
@Access('admin')
export class AdminAccountsController {
  constructor(private readonly accounts: AccountsService) {}

  // Return the new account token once so the administrator can provision the user.
  @Post('users')
  create(
    @Body() body: CreateAccountDto,
  ) {
    return this.accounts.create(body.name);
  }
  // Retried requests must reuse the same key and payload.
  @Post('users/:id/credits')
  @HttpCode(200)
  credit(
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
    @Body() body: CreditAccountDto,
    @Headers('idempotency-key') k: string,
  ) {
    return this.accounts.credit(id, body.amount, body.reference, requireIdempotencyKey(k));
  }

  @Get('users')
  list(
    @Query() q: PaginationDto,
  ) {
    return this.accounts.list(q.skip, q.take);
  }

  @Get('users/:id')
  details(
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
  ) {
    return this.accounts.get(id);
  }

  @Get('users/:id/transactions')
  async transactions(
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
    @Query() q: PaginationDto,
  ) {
    await this.accounts.get(id);
    return this.accounts.transactions(id, q.skip, q.take);
  }
}
