import { Controller, Get, HttpCode, Inject, Param, Post } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { TokenService } from '../auth/token.service';
import { userResource } from '../auth/user.resource';
import { AuditService } from '../cms/audit.service';
import { CurrentUser, Roles } from '../common/decorators/auth.decorators';
import { Client, type ClientInfo } from '../common/decorators/client.decorator';
import { RateLimit } from '../common/decorators/rate-limit';
import { ApiException } from '../common/http/api.exception';
import { ok } from '../common/http/api-response';
import { iso8601, modelNotFound, routeId } from '../common/http/laravel';
import { Role } from '../common/roles';
import { DB, type Db } from '../db/db';
import { users as usersTable } from '../db/schema';
import type { users } from '../db/types';

/** How long a "Login as" session lasts. */
export const IMPERSONATION_TTL_MS = 60 * 60 * 1000;
/** Token name, so these sessions are recognisable in personal_access_tokens. */
export const IMPERSONATION_DEVICE = 'impersonation';

/**
 * Checks, issues and audits a "Login as" token for `id`. `allowed` adds the caller's own
 * rule (an institution admin: a branch manager of its school); it runs after the 404.
 */
export async function issueImpersonation(
  db: Db,
  tokens: TokenService,
  audit: AuditService,
  admin: users,
  id: bigint,
  client: ClientInfo,
  allowed?: (target: users) => void,
) {
  const target = await db.query.users.findFirst({
    where: eq(usersTable.id, id),
    with: { schools: true, branches: true },
  });
  if (!target) throw modelNotFound('User', id);
  allowed?.(target);
  if (target.id === admin.id)
    throw new ApiException(
      'You are already signed in as yourself.',
      422,
      'impersonate_self',
    );
  if ((target.role as Role) === Role.SuperAdmin)
    throw new ApiException(
      "Super admin accounts can't be signed in as.",
      403,
      'impersonate_super_admin',
    );
  if (target.status !== 'active')
    throw new ApiException(
      'Only active accounts can be signed in as.',
      422,
      'impersonate_inactive',
    );

  // A session that ends an hour after it starts, refreshes or not.
  const pair = await tokens.issueSession(
    target,
    IMPERSONATION_DEVICE,
    IMPERSONATION_TTL_MS,
  );
  const tokenId = BigInt(pair.refresh_token.split('.', 1)[0]);
  await audit.log(
    admin,
    client,
    'user.impersonate',
    { type: 'App\\Models\\User', id: target.id },
    { role: target.role, token_id: Number(tokenId) },
  );
  return {
    token: pair.access_token,
    ...pair,
    user: userResource(target),
    expires_at: iso8601(new Date(Date.now() + IMPERSONATION_TTL_MS)),
  };
}

/**
 * not in legacy (2026-11-29): "Login as". A super admin gets a short-lived token
 * for another account to see the app as they do. security: never for another
 * super admin, yourself or an account that isn't active; every use is audited
 * (`user.impersonate`); the token expires after an hour and is revoked by the
 * web's "Return to my account" (POST /auth/logout).
 */
@Controller('super')
@Roles(Role.SuperAdmin)
export class ImpersonationController {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly tokens: TokenService,
    private readonly audit: AuditService,
  ) {}

  /** not in legacy: the latest audited actions by super admins (the Super admins page feed). */
  @Get('admin-activity')
  async activity() {
    const { rows } = await this.db.execute<{
      id: string;
      action: string;
      created_at: Date;
      ip_address: string | null;
      actor_id: string;
      actor: string;
      subject_type: string | null;
      subject_name: string | null;
    }>(sql`
      select al.id::text, al.action, al.created_at, al.ip_address, u.id::text as actor_id, u.name as actor,
             al.subject_type,
             case when al.subject_type = 'App\\Models\\User' then (select s.name from users as s where s.id = al.subject_id) end as subject_name
        from audit_logs as al join users as u on u.id = al.user_id
       where u.role = 'super_admin'
       order by al.id desc limit 15`);
    return ok(
      rows.map((r) => ({
        id: Number(r.id),
        action: r.action,
        actor: { id: Number(r.actor_id), name: r.actor },
        subject: r.subject_name,
        ip: r.ip_address,
        created_at: iso8601(new Date(r.created_at)),
      })),
    );
  }

  @Post('users/:user/impersonate')
  @HttpCode(200)
  @RateLimit(20, 'user')
  async impersonate(
    @CurrentUser() admin: users,
    @Param('user') raw: string,
    @Client() client: ClientInfo,
  ) {
    return ok(
      await issueImpersonation(
        this.db,
        this.tokens,
        this.audit,
        admin,
        routeId(raw, 'User'),
        client,
      ),
    );
  }
}
