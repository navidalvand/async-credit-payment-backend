import 'reflect-metadata';
import { Module, ValidationPipe } from '@nestjs/common';
import { APP_GUARD, NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import helmet from 'helmet';
import { Database } from './infrastructure/database';
import { RateLimit } from './infrastructure/redis';
import { Accounts } from './application/accounts';
import { Payments } from './application/payments';
import { Reports } from './application/reports';
import { AuthGuard } from './http/auth';
import { PaymentController, AdminController, PublicController } from './http/controllers';

// Composition root for HTTP only. Workers use a separate Nest application context.
@Module({
  controllers: [PaymentController, AdminController, PublicController],
  providers: [Database, RateLimit, Accounts, Payments, Reports, { provide: APP_GUARD, useClass: AuthGuard }]
})
class ApiModule {}

/** Configure request boundaries and start a stateless HTTP replica. */
async function main() {
  const app = await NestFactory.create<NestExpressApplication>(ApiModule, { bodyParser: false });
  // Limit JSON payloads before validation to bound request memory usage.
  app.useBodyParser('json', { limit: '32kb' });
  app.use(helmet({ contentSecurityPolicy: { directives: { upgradeInsecureRequests: null } } }));
  app.use((_req: unknown, res: {
    setHeader: (k: string, v: string) => void;
  }, next: () => void) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  // Prisma returns bigint for balances; serialize as decimal strings without losing precision.
  app.getHttpAdapter().getInstance().set('json replacer', (_key: string, value: unknown) => typeof value === 'bigint' ? value.toString() : value);
  // Reject unexpected fields rather than silently accepting a different contract.
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  app.enableShutdownHooks();
  await app.listen(Number(process.env.PORT ?? 3000), '0.0.0.0');
}
void main().catch(error => {
  console.error('API startup failed', error instanceof Error ? error.name : 'unknown');
  process.exit(1);
});
