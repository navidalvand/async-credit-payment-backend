import { Module } from '@nestjs/common';
import { AuthModule } from './auth/auth.module';
import { AccountsModule } from './accounts/accounts.module';
import { PaymentsModule } from './payments/payments.module';
import { ReportsModule } from './reports/reports.module';
import { HealthModule } from './health/health.module';
import { AdminUiModule } from './admin/admin-ui.module';

@Module({
  imports: [AuthModule, AccountsModule, PaymentsModule, ReportsModule, HealthModule, AdminUiModule],
})
export class AppModule {}
