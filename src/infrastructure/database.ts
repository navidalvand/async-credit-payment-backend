import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { PrismaClient, Prisma } from '@prisma/client';
@Injectable()
export class Database extends PrismaClient implements OnModuleDestroy {
  async onModuleDestroy() {
    await this.$disconnect();
  }

  /** Shared unit of work. Bound pool wait and transaction duration; use explicit row locks under READ COMMITTED. */
  atomic<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return this.$transaction(fn, {
      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
      maxWait: 5000,
      timeout: 10000
    });
  }
}

/** Lock the account for the remainder of the caller's transaction. */
export async function lockUser(tx: Prisma.TransactionClient, id: string) {
  const rows = await tx.$queryRaw<{
    id: string;
  }[]> `SELECT id FROM users WHERE id=${id}::uuid FOR UPDATE`;
  return rows.length > 0;
}

/** Serialize consumers of one payment, then read the current state under the acquired lock. */
export async function lockPayment(tx: Prisma.TransactionClient, id: string) {
  await tx.$queryRaw`SELECT id FROM payment_requests WHERE id=${id}::uuid FOR UPDATE`;
  return tx.paymentRequest.findUnique({ where: { id } });
}
