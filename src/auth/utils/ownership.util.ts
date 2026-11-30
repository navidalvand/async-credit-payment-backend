import { ForbiddenException } from '@nestjs/common';
import { Identity } from '../interfaces/authenticated-request.interface';

/** Prevent a user from acting on another account. Administrators may act on any account. */
export function requireOwnership(actor: Identity, userId: string) {
  if (actor.role !== 'admin' && actor.userId !== userId) {
    throw new ForbiddenException();
  }
}
