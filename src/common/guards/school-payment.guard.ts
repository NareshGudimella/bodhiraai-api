import {
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { eq } from 'drizzle-orm';
import { DB, type Db } from '../../db/db';
import { schools } from '../../db/schema';
import { IS_PUBLIC, type AuthedRequest } from '../decorators/auth.decorators';
import { ApiException } from '../http/api.exception';
import { Role } from '../roles';
import { PASSWORD_CHANGE_ALLOWED } from './password-change.guard';

/** What the Institution Admin needs to pay. */
const BILLING_ALLOWED = new Set([
  'GET /admin/billing',
  'POST /admin/billing/checkout',
  'GET /admin/billing/invoices',
  'GET /admin/billing/invoices/:invoice/download',
]);

/**
 * not in legacy (2026-12-19): an institution created as "Not paid" (`schools.payment_due`) can only
 * pay: its admin reaches Billing, everyone else in it nothing but their account and sign-out
 * (403 `payment_required`). A paid order or a plan grant clears the flag. Runs after
 * PasswordChangeGuard. "Login as" sessions are blocked too: they see what the institution sees.
 */
@Injectable()
export class SchoolPaymentGuard implements CanActivate {
  /** Schools known to owe nothing. The flag is only ever set when a school is created, so this never goes stale. */
  private readonly clear = new Set<bigint>();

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
    const id = req.user?.school_id;
    if (!id || this.clear.has(id)) return true;
    const school = await this.db.query.schools.findFirst({
      where: eq(schools.id, id),
      columns: { payment_due: true },
    });
    if (!school?.payment_due) {
      this.clear.add(id);
      return true;
    }
    const route = req.route as { path?: string } | undefined;
    const path = String(route?.path ?? '').replace(/^\/api\/v1/, '');
    const key = `${req.method} ${path}`;
    const admin = req.user.role === (Role.Admin as string);
    if (PASSWORD_CHANGE_ALLOWED.has(key) || (admin && BILLING_ALLOWED.has(key)))
      return true;
    throw new ApiException(
      admin
        ? 'Your plan is not paid yet. Pay the plan to continue.'
        : "Your institution's plan is not paid yet. Please contact your institution.",
      403,
      'payment_required',
    );
  }
}
