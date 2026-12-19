import {
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { eq } from 'drizzle-orm';
import { DB, type Db } from '../../db/db';
import { personal_access_tokens } from '../../db/schema';
import { IMPERSONATION_DEVICE } from '../../super/impersonation.controller';
import { IS_PUBLIC, type AuthedRequest } from '../decorators/auth.decorators';
import { ApiException } from '../http/api.exception';

/**
 * What the web and mobile change-password screens and shells call while the
 * flag is set: the account, the change itself, sign-out and sessions, and the
 * shell's harmless reads (unread count, appearance, language).
 */
export const PASSWORD_CHANGE_ALLOWED = new Set([
  'GET /auth/me',
  'POST /me/password',
  'POST /auth/logout',
  'POST /auth/logout-others',
  'POST /auth/logout-all',
  'GET /auth/sessions',
  'DELETE /auth/sessions/:session',
  'GET /me/notifications',
  'GET /me/preferences',
  'POST /me/locale',
  'POST /me/devices',
  'DELETE /me/devices',
]);

/**
 * not in legacy (2026-12-06): while `users.must_change_password` is set (a
 * password set by staff), every authenticated route but the allowlist answers
 * 403 `password_change_required`. Public routes (refresh, login, the site)
 * are never blocked; "Login as" sessions are exempt. Runs after
 * TokenAuthGuard.
 */
@Injectable()
export class PasswordChangeGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @Inject(DB) private readonly db: Db,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (
      ctx.getType() !== 'http' ||
      this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [
        ctx.getHandler(),
        ctx.getClass(),
      ])
    )
      return true;
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    if (!req.user?.must_change_password || req.tokenId === undefined)
      return true;
    const route = req.route as { path?: string } | undefined;
    const path = String(route?.path ?? '').replace(/^\/api\/v1/, '');
    if (PASSWORD_CHANGE_ALLOWED.has(`${req.method} ${path}`)) return true;
    const token = await this.db.query.personal_access_tokens.findFirst({
      where: eq(personal_access_tokens.id, req.tokenId),
      columns: { name: true },
    });
    if (token?.name === IMPERSONATION_DEVICE) return true;
    throw new ApiException(
      'Change your password to continue.',
      403,
      'password_change_required',
    );
  }
}
