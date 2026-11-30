import { IsInt, IsString, Length, Max, Min } from 'class-validator';
import { MAX_AMOUNT } from '../../common/constants/money.constants';

/** Top-up amount and audit reference, in integer minor units. */
export class CreditAccountDto {
  @IsInt()
  @Min(1)
  @Max(MAX_AMOUNT)
  amount!: number;
  @IsString()
  @Length(1, 128)
  reference!: string;
}
