import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { WorkerModule } from './worker.module';
import { PaymentWorkerService } from './payment-worker.service';

/** Boot a standalone Nest context without an HTTP listener. */
async function main() {
  const app = await NestFactory.createApplicationContext(WorkerModule);
  const runner = app.get(PaymentWorkerService);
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
