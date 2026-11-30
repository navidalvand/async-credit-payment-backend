import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  Query,
  Headers,
  Header,
  HttpCode,
  ParseUUIDPipe,
  ForbiddenException,
  BadRequestException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Accounts } from '../application/accounts';
import { Payments } from '../application/payments';
import { Reports } from '../application/reports';
import { Database } from '../infrastructure/database';
import { RateLimit } from '../infrastructure/redis';
import { Access, Actor, Identity } from './auth';
import { CreateUserDto, CreditDto, PaymentDto, PageDto, ReportDto } from './dto';

/** Require a bounded, client-generated idempotency key for every financial write. */
function key(value: string | undefined) {
  if (!value || !/^[A-Za-z0-9._:-]{8,128}$/.test(value))
    throw new BadRequestException('Valid Idempotency-Key required (8-128 characters)');
  return value;
}

/** Prevent a user from acting on another account. Administrators may act on any account. */
function own(actor: Identity, userId: string) {
  if (actor.role !== 'admin' && actor.userId !== userId)
    throw new ForbiddenException();
}

/** Customer-facing endpoints. Authorization is enforced here and in the global guard. */
@Controller('v1')
export class PaymentController {
  constructor(private readonly accounts: Accounts, private readonly payments: Payments) { }
  // Acknowledge durable acceptance; the worker owns the final payment outcome.
  @Post('payments')
  @HttpCode(202)
  submit(
    @Body()
    body: PaymentDto,
    @Headers('idempotency-key')
    k: string,
    @Actor()
    actor: Identity) {
    own(actor, body.userId);
    return this.payments.submit(body, key(k));
  }
  // The service scopes this lookup to the authenticated user to avoid revealing another payment.
  @Get('payments/:id')
  get(
    @Param('id', new ParseUUIDPipe({ version: '4' }))
    id: string,
    @Actor()
    actor: Identity) {
    return this.payments.get(id, actor.role === 'user' ? actor.userId : undefined);
  }

  @Get('users/:id/balance')
  balance(
    @Param('id', new ParseUUIDPipe({ version: '4' }))
    id: string,
    @Actor()
    actor: Identity) {
    own(actor, id);
    return this.accounts.get(id);
  }
}

/** Privileged account management and reports; no direct balance mutation from the controller. */
@Controller('v1/admin')
@Access('admin')
export class AdminController {
  constructor(private readonly accounts: Accounts, private readonly reports: Reports) { }
  // Return the new account token once so the administrator can provision the user.
  @Post('users')
  create(
    @Body()
    body: CreateUserDto) {
    return this.accounts.create(body.name);
  }
  // Retried requests must reuse the same key and payload.
  @Post('users/:id/credits')
  @HttpCode(200)
  credit(
    @Param('id', new ParseUUIDPipe({ version: '4' }))
    id: string,
    @Body()
    body: CreditDto,
    @Headers('idempotency-key')
    k: string) {
    return this.accounts.credit(id, body.amount, body.reference, key(k));
  }

  @Get('users')
  list(
    @Query()
    q: PageDto) {
    return this.accounts.list(q.skip, q.take);
  }

  @Get('users/:id')
  details(
    @Param('id', new ParseUUIDPipe({ version: '4' }))
    id: string) {
    return this.accounts.get(id);
  }

  @Get('users/:id/transactions')
  async transactions(
    @Param('id', new ParseUUIDPipe({ version: '4' }))
    id: string,
    @Query()
    q: PageDto) {
    await this.accounts.get(id);
    return this.accounts.transactions(id, q.skip, q.take);
  }

  @Get('users/:id/usage')
  async usage(
    @Param('id', new ParseUUIDPipe({ version: '4' }))
    id: string) {
    await this.accounts.get(id);
    return this.reports.usage(id);
  }
  // Limit report windows to avoid unbounded aggregation work.
  @Get('reports')
  aggregate(
    @Query()
    q: ReportDto) {
    const from = new Date(q.from), to = new Date(q.to);
    if (!Number.isFinite(+from) || !Number.isFinite(+to) || from >= to || +to - +from > 3660 * 86400000)
      throw new BadRequestException('Invalid report range (maximum 10 years)');
    return this.reports.aggregate(q.period, from, to);
  }
}

/** Public health probes and static admin shell; all underlying data routes remain protected. */
@Controller()
@Access('public')
export class PublicController {
  constructor(private readonly db: Database, private readonly rate: RateLimit) { }
  @Get('health/live')
  live() {
    return { status: 'ok' };
  }
  // HTTP acceptance needs PostgreSQL and Redis, not RabbitMQ; the outbox bridges broker outages.
  @Get('health/ready')
  async ready() {
    try {
      await Promise.all([this.db.$queryRaw`SELECT 1`, this.rate.ping()]);
      return { status: 'ready' };
    } catch {
      throw new ServiceUnavailableException('Dependency unavailable');
    }
  }

  @Get('admin')
  @Header('Content-Type', 'text/html; charset=utf-8')
  admin() {
    return readFileSync(join(process.cwd(), 'public/admin.html'), 'utf8');
  }

  @Get('admin.js')
  @Header('Content-Type', 'application/javascript; charset=utf-8')
  script() {
    return readFileSync(join(process.cwd(), 'public/admin.js'), 'utf8');
  }
}
