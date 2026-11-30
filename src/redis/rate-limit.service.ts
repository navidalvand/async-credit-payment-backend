import { Injectable, OnModuleDestroy } from '@nestjs/common';
import Redis from 'ioredis';
import { required } from '../config/environment';

/** Coordinates request limits across every API replica; Redis never owns financial state. */
@Injectable()
export class RateLimitService implements OnModuleDestroy {
  // Bounded timeouts and no offline queue prevent protected requests from hanging during outages.
  private readonly redis = new Redis(required('REDIS_URL'), {
    connectTimeout: 2000,
    commandTimeout: 1500,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false
  });
  constructor() {
    // ioredis emits connection errors; readiness and protected requests surface outages.
    this.redis.on('error', () => {});
  }

  /** Atomic fixed-window counter: increment and establish the 60-second expiry together in Redis. */
  async allow(identity: string, limit: number) {
    const result = await this.redis.eval(
      `
        local n = redis.call('INCR', KEYS[1])
        if n == 1 then
          redis.call('EXPIRE', KEYS[1], 60)
        end
        return n
      `,
      1,
      `credit:rate:${identity}`,
    );
    return Number(result) <= limit;
  }

  ping() {
    return this.redis.ping();
  }

  onModuleDestroy() {
    this.redis.disconnect();
  }
}
