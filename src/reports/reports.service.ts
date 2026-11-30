import { Injectable } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';

/** Compute usage and period totals from immutable ledger entries. */
@Injectable()
export class ReportsService {
  constructor(private readonly db: PrismaService) {}

  /** Group committed ledger entries by UTC period over the half-open interval [from, to). */
  aggregate(period: 'day' | 'month' | 'year', from: Date, to: Date) {
    // Return exact sums as strings: aggregation can exceed JavaScript safe integer precision.
    return this.db.$queryRaw`SELECT date_trunc(${period}::text, created_at AT TIME ZONE 'UTC')::text AS period,
      COALESCE(SUM(amount) FILTER (WHERE type='CREDIT'),0)::text AS credits,
      COALESCE(SUM(amount) FILTER (WHERE type='DEBIT'),0)::text AS debits,
      COUNT(*)::text AS transactions FROM transactions WHERE created_at >= ${from} AND created_at < ${to}
      GROUP BY 1 ORDER BY 1`;
  }

  /** Compute lifetime credit, debit and payment totals for one account. */
  usage(userId: string) {
    return this.db.$queryRaw`SELECT COALESCE(SUM(amount) FILTER (WHERE type='CREDIT'),0)::text AS credits,
      COALESCE(SUM(amount) FILTER (WHERE type='DEBIT'),0)::text AS debits,
      COUNT(*) FILTER (WHERE type='DEBIT')::text AS payment_count FROM transactions WHERE user_id=${userId}::uuid`;
  }
}
