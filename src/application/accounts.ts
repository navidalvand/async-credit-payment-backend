import { Injectable, NotFoundException, ConflictException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { Database, lockUser } from '../infrastructure/database';
import { MAX_AMOUNT, sha256 } from '../domain/payment';
const publicUser = { id: true, name: true, balance: true, createdAt: true } as const;
@Injectable()
export class Accounts {
  constructor(private readonly db: Database) {}
  async create(name: string) {
    const token = randomBytes(32).toString('hex');
    const user = await this.db.user.create({ data: { name, tokenHash: sha256(token) }, select: publicUser });
    return { ...user, token };
  }
  async get(id: string) {
    const user = await this.db.user.findUnique({ where: { id }, select: publicUser });
    if (!user) throw new NotFoundException('User not found');
    return user;
  }
  async credit(userId: string, amount: number, reference: string, key: string) {
    return this.db.atomic(async tx => {
      if (!await lockUser(tx, userId)) throw new NotFoundException('User not found');
      const existing = await tx.transaction.findUnique({ where: { userId_creditKey: { userId, creditKey: key } } });
      if (existing) {
        if (existing.amount !== BigInt(amount) || existing.reference !== reference) throw new ConflictException('Idempotency key payload mismatch');
        return existing;
      }
      const updated = await tx.user.updateMany({ where: { id: userId, balance: { lte: BigInt(MAX_AMOUNT - amount) } }, data: { balance: { increment: BigInt(amount) } } });
      if (!updated.count) throw new ConflictException('Balance limit exceeded');
      return tx.transaction.create({ data: { userId, amount: BigInt(amount), reference, creditKey: key, type: 'CREDIT' } });
    });
  }
  list(skip: number, take: number) { return this.db.user.findMany({ skip, take, orderBy: [{createdAt:'desc'},{id:'desc'}], select: publicUser }); }
  transactions(userId: string, skip: number, take: number) {
    return this.db.transaction.findMany({ where: { userId }, skip, take, orderBy: [{createdAt:'desc'},{id:'desc'}] });
  }
}
