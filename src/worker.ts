import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Database } from './infrastructure/database';
import { Payments } from './application/payments';
import { Runner } from './worker/runner';

// No HTTP server or Redis client is needed in the background worker.
@Module({ providers: [Database, Payments, Runner] })
class WorkerModule {}

async function main() {
  const app = await NestFactory.createApplicationContext(WorkerModule);
  const runner = app.get(Runner);
  // Stop accepting deliveries, drain in-flight work, then release database connections.
  process.once('SIGTERM', () => runner.stop());
  process.once('SIGINT', () => runner.stop());
  try {
    await runner.run();
  } finally {
    await app.close();
  }
}
void main().catch(() => {
  console.error('Worker fatal error');
  process.exit(1);
});
