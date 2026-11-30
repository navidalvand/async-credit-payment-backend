import {
  Controller,
  Get,
  Param,
  Query,
  ParseUUIDPipe,
  BadRequestException,
} from '@nestjs/common';
import { Access } from '../auth/decorators/access.decorator';
import { AccountsService } from '../accounts/accounts.service';
import { ReportsService } from './reports.service';
import { ReportQueryDto } from './dto/report-query.dto';

@Controller('v1/admin')
@Access('admin')
export class ReportsController {
  constructor(private readonly accounts: AccountsService, private readonly reports: ReportsService) {}

  @Get('users/:id/usage')
  async usage(
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
  ) {
    await this.accounts.get(id);
    return this.reports.usage(id);
  }
  // Limit report windows to avoid unbounded aggregation work.
  @Get('reports')
  aggregate(
    @Query() q: ReportQueryDto,
  ) {
    const from = new Date(q.from), to = new Date(q.to);
    if (!Number.isFinite(+from) || !Number.isFinite(+to) || from >= to || +to - +from > 3660 * 86400000)
      throw new BadRequestException('Invalid report range (maximum 10 years)');
    return this.reports.aggregate(q.period, from, to);
  }
}
