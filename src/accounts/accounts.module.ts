import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { AccountsService } from './accounts.service';
import { AccountsController } from './accounts.controller';
import { AdminAccountsController } from './admin-accounts.controller';

/** Account provisioning, customer balance reads and privileged ledger operations. */
@Module({
  imports: [DatabaseModule],
  controllers: [AccountsController, AdminAccountsController],
  providers: [AccountsService],
  exports: [AccountsService],
})
export class AccountsModule {}
