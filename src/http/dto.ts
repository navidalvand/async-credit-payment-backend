import {
  IsInt,
  IsString,
  IsUUID,
  Length,
  Max,
  Min,
  IsOptional,
  IsIn,
  IsISO8601,
} from 'class-validator';
import { Type } from 'class-transformer';
import { MAX_AMOUNT } from '../domain/payment';

/** Validated submission body; ownership and idempotency are checked separately. */
export class PaymentDto {
  @IsUUID('4')
  userId!: string;
  @IsInt()
  @Min(1)
  @Max(MAX_AMOUNT)
  amount!: number;
  @IsString()
  @Length(1, 128)
  reference!: string;
  @IsString()
  @Length(1, 512)
  description!: string;
}

/** Top-up amount and audit reference, in integer minor units. */
export class CreditDto {
  @IsInt()
  @Min(1)
  @Max(MAX_AMOUNT)
  amount!: number;
  @IsString()
  @Length(1, 128)
  reference!: string;
}

/** Minimal account provisioning contract. */
export class CreateUserDto {
  @IsString()
  @Length(1, 100)
  name!: string;
}

/** Bounded offset pagination; query strings are converted to integers. */
export class PageDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(100000)
  skip = 0;
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  take = 50;
}

/** UTC reporting window; the controller also checks ordering and maximum duration. */
export class ReportDto {
  @IsIn(['day', 'month', 'year'])
  period!: 'day' | 'month' | 'year';
  @IsISO8601({ strict: true, strictSeparator: true })
  from!: string;
  @IsISO8601({ strict: true, strictSeparator: true })
  to!: string;
}
