import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { Access } from '../auth/decorators/access.decorator';
import { PrismaService } from '../database/prisma.service';
import { RateLimitService } from '../redis/rate-limit.service';

/** Public liveness and dependency readiness probes. */
@Controller()
@Access('public')
export class HealthController {
  constructor(private readonly db: PrismaService, private readonly rate: RateLimitService) {}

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
}
