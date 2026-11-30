import { IsInt, IsString, IsUUID, Length, Max, Min } from 'class-validator';
import { MAX_AMOUNT } from '../../common/constants/money.constants';

/** Validated submission body; ownership and idempotency are checked separately. */
export class CreatePaymentDto {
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
