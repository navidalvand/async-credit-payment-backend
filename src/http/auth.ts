import {
  CanActivate,
  ExecutionContext,
  Injectable,
  SetMetadata,
  UnauthorizedException,
  ForbiddenException,
  ServiceUnavailableException,
  HttpException,
  createParamDecorator,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { timingSafeEqual } from 'node:crypto';
import { Request } from 'express';
import { Database } from '../infrastructure/database';
import { RateLimit } from '../infrastructure/redis';
import { adminToken } from '../infrastructure/config';
import { sha256 } from '../domain/payment';

// Route metadata is interpreted by the global guard; protected routes default to user access.

export const Access = (role: 'public' | 'admin' | 'user') => SetMetadata('access', role);
export type Identity = {
  role: 'admin' | 'user';
  userId?: string;
};
type AuthRequest = Request & {
  identity: Identity;
};

/** Expose only the identity established by the guard, never a caller-supplied user ID. */
export const Actor = createParamDecorator((_data: unknown, ctx: ExecutionContext) => ctx.switchToHttp().getRequest<AuthRequest>().identity);
@Injectable()
export class AuthGuard implements CanActivate {
  private readonly adminHash = Buffer.from(sha256(adminToken()), 'hex');
  constructor(private readonly reflector: Reflector, private readonly db: Database, private readonly rate: RateLimit) { }
  /** Authenticate the bearer token, enforce role access and apply a shared rate budget. */
  async canActivate(ctx: ExecutionContext) {
    const access = this.reflector.getAllAndOverride<string>('access', [ctx.getHandler(), ctx.getClass()]) ?? 'user';
    if (access === 'public')
      return true;
    const req = ctx.switchToHttp().getRequest<AuthRequest>();
    const match = /^Bearer ([!-~]{32,256})$/.exec(req.headers.authorization ?? '');
    if (!match)
      throw new UnauthorizedException();
    const hash = sha256(match[1]);
    // Compare fixed-length admin digests in constant time; user tokens are looked up by digest.
    if (timingSafeEqual(Buffer.from(hash, 'hex'), this.adminHash))
      req.identity = { role: 'admin' };
    else {
      const user = await this.db.user.findUnique({ where: { tokenHash: hash }, select: { id: true } });
      if (!user)
        throw new UnauthorizedException();
      req.identity = { role: 'user', userId: user.id };
    }
    if (access === 'admin' && req.identity.role !== 'admin')
      throw new ForbiddenException();
    // Fail closed on Redis outages instead of silently bypassing the distributed limit.
    let allowed: boolean;
    try {
      allowed = await this.rate.allow(req.identity.userId ?? 'admin', req.identity.role === 'admin' ? 1000 : 600);
    } catch {
      throw new ServiceUnavailableException('Rate limiter unavailable');
    }
    if (!allowed)
      throw new HttpException('Rate limit exceeded', 429);
    return true;
  }
}
