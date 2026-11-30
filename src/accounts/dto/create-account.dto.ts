import { IsString, Length } from 'class-validator';

/** Minimal account provisioning contract. */
export class CreateAccountDto {
  @IsString()
  @Length(1, 100)
  name!: string;
}
