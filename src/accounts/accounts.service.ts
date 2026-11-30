import { Injectable, NotFoundException, ConflictException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { PrismaService } from '../database/prisma.service';
import { lockUser } from '../database/row-locks';
import { MAX_AMOUNT } from '../common/constants/money.constants';
import { sha256 } from '../common/utils/hash.util';

// Explicit projection: token hashes must never appear in account responses.
const publicUser = { id: true, name: true, balance: true, createdAt: true } as const;
/** Owns account credentials, reads and atomic credit operations. Debits belong to the payment processor. */
@Injectable()
export class AccountsService {
  constructor(private readonly db: PrismaService) {}

  /** Issue a random bearer token once; persist only its SHA-256 digest. */
  async create(name: string) {
    const token = randomBytes(32).toString('hex');
    const user = await this.db.user.create({
      data: { name, tokenHash: sha256(token) },
      select: publicUser,
    });
    return { ...user, token };
  }

  /** Read an account without exposing stored credentials. */
  async get(id: string) {
    const user = await this.db.user.findUnique({ where: { id }, select: publicUser });
    if (!user)
      throw new NotFoundException('User not found');
    return user;
  }

  /** Atomically top up an account and append its ledger entry. A repeated key returns the original credit. */
  async credit(userId: string, amount: number, reference: string, key: string) {
    return this.db.atomic(async (tx) => {
      // Lock before checking the key so concurrent top-ups cannot both create a credit.
      if (!await lockUser(tx, userId))
        throw new NotFoundException('User not found');
      const existing = await tx.transaction.findUnique({
        where: { userId_creditKey: { userId, creditKey: key } },
      });
      if (existing) {
        if (existing.amount !== BigInt(amount) || existing.reference !== reference)
          throw new ConflictException('Idempotency key payload mismatch');
        return existing;
      }
      // Enforce the balance ceiling in the UPDATE itself, not just in a prior read.
      const updated = await tx.user.updateMany({
        where: { id: userId, balance: { lte: BigInt(MAX_AMOUNT - amount) } },
        data: { balance: { increment: BigInt(amount) } }
      });
      if (!updated.count)
        throw new ConflictException('Balance limit exceeded');
      return tx.transaction.create({
        data: { userId, amount: BigInt(amount), reference, creditKey: key, type: 'CREDIT' }
      });
    });
  }

  /** Stable ordering for the MVP offset-based administrative listing. */
  list(skip: number, take: number) {
    return this.db.user.findMany({
      skip,
      take,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: publicUser,
    });
  }

  /** List immutable ledger entries in reverse chronological order. */
  transactions(userId: string, skip: number, take: number) {
    return this.db.transaction.findMany({
      where: { userId },
      skip,
      take,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
  }
}
