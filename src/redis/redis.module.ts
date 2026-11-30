import { Module } from '@nestjs/common';
import { RateLimitService } from './rate-limit.service';

/** Expose a shared rate-limit client to the HTTP application. */
@Module({
  providers: [RateLimitService],
  exports: [RateLimitService],
})
export class RedisModule {}
