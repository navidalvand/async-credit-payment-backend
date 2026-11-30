import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import { AuthRequest } from '../interfaces/authenticated-request.interface';

/** Expose only the identity established by the guard, never a caller-supplied user ID. */
export const Actor = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext) =>
    ctx.switchToHttp().getRequest<AuthRequest>().identity,
);
