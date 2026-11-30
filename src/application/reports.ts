import { Injectable } from '@nestjs/common';
import { Database } from '../infrastructure/database';
@Injectable()
export class Reports {
  constructor(private readonly db: Database) {}
  aggregate(period: 'day'|'month'|'year', from: Date, to: Date) {
    return this.db.$queryRaw`SELECT date_trunc(${period}::text, created_at AT TIME ZONE 'UTC')::text AS period,
      COALESCE(SUM(amount) FILTER (WHERE type='CREDIT'),0)::text AS credits,
      COALESCE(SUM(amount) FILTER (WHERE type='DEBIT'),0)::text AS debits,
      COUNT(*)::text AS transactions FROM transactions WHERE created_at >= ${from} AND created_at < ${to}
      GROUP BY 1 ORDER BY 1`;
  }
  usage(userId: string) {
    return this.db.$queryRaw`SELECT COALESCE(SUM(amount) FILTER (WHERE type='CREDIT'),0)::text AS credits,
      COALESCE(SUM(amount) FILTER (WHERE type='DEBIT'),0)::text AS debits,
      COUNT(*) FILTER (WHERE type='DEBIT')::text AS payment_count FROM transactions WHERE user_id=${userId}::uuid`;
  }
}
