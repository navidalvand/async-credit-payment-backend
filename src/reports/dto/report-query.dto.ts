import { IsIn, IsISO8601 } from 'class-validator';

/** UTC reporting window; the controller also checks ordering and maximum duration. */
export class ReportQueryDto {
  @IsIn(['day', 'month', 'year'])
  period!: 'day' | 'month' | 'year';
  @IsISO8601({ strict: true, strictSeparator: true })
  from!: string;
  @IsISO8601({ strict: true, strictSeparator: true })
  to!: string;
}
