import { Controller, Get, Post, Body, Param, Query, Headers, Header, HttpCode, ParseUUIDPipe, ForbiddenException, BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Accounts } from '../application/accounts';
import { Payments } from '../application/payments';
import { Reports } from '../application/reports';
import { Database } from '../infrastructure/database';
import { RateLimit } from '../infrastructure/redis';
import { Access, Actor, Identity } from './auth';
import { CreateUserDto, CreditDto, PaymentDto, PageDto, ReportDto } from './dto';
function key(value: string | undefined) {
  if (!value || !/^[A-Za-z0-9._:-]{8,128}$/.test(value)) throw new BadRequestException('Valid Idempotency-Key required (8-128 characters)');
  return value;
}
function own(actor: Identity, userId: string) {
  if (actor.role !== 'admin' && actor.userId !== userId) throw new ForbiddenException();
}
@Controller('v1')
export class PaymentController {
  constructor(private readonly accounts: Accounts, private readonly payments: Payments) {}
  @Post('payments') @HttpCode(202)
  submit(@Body() body: PaymentDto, @Headers('idempotency-key') k: string, @Actor() actor: Identity) {
    own(actor, body.userId); return this.payments.submit(body,key(k));
  }
  @Get('payments/:id')
  get(@Param('id',new ParseUUIDPipe({version:'4'})) id: string,@Actor() actor: Identity) {
    return this.payments.get(id,actor.role === 'user' ? actor.userId : undefined);
  }
  @Get('users/:id/balance')
  balance(@Param('id',new ParseUUIDPipe({version:'4'})) id: string,@Actor() actor: Identity) {
    own(actor,id); return this.accounts.get(id);
  }
}
@Controller('v1/admin') @Access('admin')
export class AdminController {
  constructor(private readonly accounts: Accounts,private readonly reports: Reports) {}
  @Post('users') create(@Body() body: CreateUserDto) { return this.accounts.create(body.name); }
  @Post('users/:id/credits') @HttpCode(200)
  credit(@Param('id',new ParseUUIDPipe({version:'4'})) id:string,@Body() body: CreditDto,@Headers('idempotency-key') k:string) {
    return this.accounts.credit(id,body.amount,body.reference,key(k));
  }
  @Get('users') list(@Query() q:PageDto) { return this.accounts.list(q.skip,q.take); }
  @Get('users/:id') details(@Param('id',new ParseUUIDPipe({version:'4'})) id:string) { return this.accounts.get(id); }
  @Get('users/:id/transactions') async transactions(@Param('id',new ParseUUIDPipe({version:'4'})) id:string,@Query() q:PageDto) {
    await this.accounts.get(id); return this.accounts.transactions(id,q.skip,q.take);
  }
  @Get('users/:id/usage') async usage(@Param('id',new ParseUUIDPipe({version:'4'})) id:string) {
    await this.accounts.get(id); return this.reports.usage(id);
  }
  @Get('reports') aggregate(@Query() q:ReportDto) {
    const from = new Date(q.from), to = new Date(q.to);
    if (!Number.isFinite(+from) || !Number.isFinite(+to) || from >= to || +to - +from > 3660*86400000) throw new BadRequestException('Invalid report range (maximum 10 years)');
    return this.reports.aggregate(q.period,from,to);
  }
}
@Controller() @Access('public')
export class PublicController {
  constructor(private readonly db:Database,private readonly rate:RateLimit) {}
  @Get('health/live') live() { return {status:'ok'}; }
  @Get('health/ready') async ready() {
    try { await Promise.all([this.db.$queryRaw`SELECT 1`,this.rate.ping()]); return {status:'ready'}; }
    catch { throw new ServiceUnavailableException('Dependency unavailable'); }
  }
  @Get('admin') @Header('Content-Type','text/html; charset=utf-8') admin() { return readFileSync(join(process.cwd(),'public/admin.html'),'utf8'); }
  @Get('admin.js') @Header('Content-Type','application/javascript; charset=utf-8') script() { return readFileSync(join(process.cwd(),'public/admin.js'),'utf8'); }
}
