import { Injectable, OnModuleDestroy } from '@nestjs/common';
import Redis from 'ioredis';
import { required } from './config';
@Injectable()
export class RateLimit implements OnModuleDestroy {
  private readonly redis = new Redis(required('REDIS_URL'), { connectTimeout: 2000, commandTimeout: 1500, maxRetriesPerRequest: 1, enableOfflineQueue: false });
  constructor() { this.redis.on('error', () => { /* readiness reports outages */ }); }
  async allow(identity: string, limit: number) {
    const result = await this.redis.eval(`local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],60) end; return n`, 1, `credit:rate:${identity}`);
    return Number(result) <= limit;
  }
  ping() { return this.redis.ping(); }
  onModuleDestroy() { this.redis.disconnect(); }
}
