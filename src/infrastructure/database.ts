import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { PrismaClient, Prisma } from '@prisma/client';
@Injectable()
export class Database extends PrismaClient implements OnModuleDestroy {
  async onModuleDestroy() { await this.$disconnect(); }
  atomic<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return this.$transaction(fn, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, maxWait: 5000, timeout: 10000 });
  }
}
export async function lockUser(tx: Prisma.TransactionClient, id: string) {
  const rows = await tx.$queryRaw<{id:string}[]>`SELECT id FROM users WHERE id=${id}::uuid FOR UPDATE`;
  return rows.length > 0;
}
export async function lockPayment(tx: Prisma.TransactionClient, id: string) {
  await tx.$queryRaw`SELECT id FROM payment_requests WHERE id=${id}::uuid FOR UPDATE`;
  return tx.paymentRequest.findUnique({ where: { id } });
}
