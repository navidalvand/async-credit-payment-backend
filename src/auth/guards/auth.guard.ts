import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
  ForbiddenException,
  ServiceUnavailableException,
  HttpException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { timingSafeEqual } from 'node:crypto';
import { PrismaService } from '../../database/prisma.service';
import { RateLimitService } from '../../redis/rate-limit.service';
import { adminToken, rateLimitBudget } from '../../config/environment';
import { sha256 } from '../../common/utils/hash.util';
import { AuthRequest } from '../interfaces/authenticated-request.interface';

/** Authenticates requests before controllers run and enforces a shared rate budget. */
@Injectable()
export class AuthGuard implements CanActivate {
  private readonly adminHash = Buffer.from(sha256(adminToken()), 'hex');
  constructor(
    private readonly reflector: Reflector,
    private readonly db: PrismaService,
    private readonly rate: RateLimitService,
  ) {}

  /** Authenticate the bearer token, enforce role access and apply a shared rate budget. */
  async canActivate(ctx: ExecutionContext) {
    // Method metadata takes priority over controller metadata; absence is protected.
    const access = this.reflector.getAllAndOverride<string>('access', [
      ctx.getHandler(),
      ctx.getClass(),
    ]) ?? 'user';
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
      const user = await this.db.user.findUnique({
        where: { tokenHash: hash },
        select: { id: true },
      });
      if (!user)
        throw new UnauthorizedException();
      req.identity = { role: 'user', userId: user.id };
    }
    if (access === 'admin' && req.identity.role !== 'admin')
      throw new ForbiddenException();
    // Fail closed on Redis outages instead of silently bypassing the distributed limit.
    let allowed: boolean;
    try {
      allowed = await this.rate.allow(req.identity.userId ?? 'admin', rateLimitBudget(req.identity.role));
    } catch {
      throw new ServiceUnavailableException('Rate limiter unavailable');
    }
    if (!allowed)
      throw new HttpException('Rate limit exceeded', 429);
    return true;
  }
}
