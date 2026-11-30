import { BadRequestException } from '@nestjs/common';

/** Require a bounded, client-generated idempotency key for every financial write. */
export function requireIdempotencyKey(value: string | undefined) {
  if (!value || !/^[A-Za-z0-9._:-]{8,128}$/.test(value)) {
    throw new BadRequestException('Valid Idempotency-Key required (8-128 characters)');
  }
  return value;
}
