import { IsInt, IsString, IsUUID, Length, Max, Min, IsOptional, IsIn, IsISO8601 } from 'class-validator';
import { Type } from 'class-transformer';
import { MAX_AMOUNT } from '../domain/payment';
export class PaymentDto {
  @IsUUID('4') userId!: string;
  @IsInt() @Min(1) @Max(MAX_AMOUNT) amount!: number;
  @IsString() @Length(1,128) reference!: string;
  @IsString() @Length(1,512) description!: string;
}
export class CreditDto {
  @IsInt() @Min(1) @Max(MAX_AMOUNT) amount!: number;
  @IsString() @Length(1,128) reference!: string;
}
export class CreateUserDto { @IsString() @Length(1,100) name!: string; }
export class PageDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) @Max(100000) skip = 0;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) take = 50;
}
export class ReportDto {
  @IsIn(['day','month','year']) period!: 'day'|'month'|'year';
  @IsISO8601({strict:true,strictSeparator:true}) from!: string;
  @IsISO8601({strict:true,strictSeparator:true}) to!: string;
}
