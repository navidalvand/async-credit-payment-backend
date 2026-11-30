import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { DatabaseModule } from '../database/database.module';
import { RedisModule } from '../redis/redis.module';
import { AuthGuard } from './guards/auth.guard';

// Register the guard only in the HTTP application. Background workers do not need Redis or HTTP auth.
@Module({
  imports: [DatabaseModule, RedisModule],
  providers: [{ provide: APP_GUARD, useClass: AuthGuard }],
})
export class AuthModule {}
