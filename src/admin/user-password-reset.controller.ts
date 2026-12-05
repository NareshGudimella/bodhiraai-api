import {
  Body,
  Controller,
  HttpCode,
  Inject,
  Param,
  Post,
} from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { Client, type ClientInfo } from '../common/decorators/client.decorator';
import { CurrentUser, Roles } from '../common/decorators/auth.decorators';
import { RateLimit } from '../common/decorators/rate-limit';
import { ok } from '../common/http/api-response';
import { modelNotFound, routeId } from '../common/http/laravel';
import { Role } from '../common/roles';
import { DB, type Db } from '../db/db';
import { users as usersTable } from '../db/schema';
import type { users } from '../db/types';
import { UserPasswordResetService } from './user-password-reset.service';

/**
 * not in legacy (2026-12-05): POST /api/v1/users/:user/password-reset
 * `{method: 'link'}` emails the reset link; `{method: 'set', password}` sets a temporary
 * password (`must_change_password`). Either way the user is signed out everywhere.
 * Scope rules: UserPasswordResetService.
 */
@Controller('users/:user/password-reset')
@Roles(Role.SuperAdmin, Role.Admin, Role.BranchManager, Role.Teacher)
export class UserPasswordResetController {
  constructor(
    private readonly resets: UserPasswordResetService,
    @Inject(DB) private readonly db: Db,
  ) {}

  @Post()
  @HttpCode(200)
  @RateLimit(30, 'user', 60 * 60_000)
  async reset(
    @CurrentUser() actor: users,
    @Param('user') raw: string,
    @Body() body: unknown,
    @Client() client: ClientInfo,
  ) {
    const id = routeId(raw, 'User');
    const target = await this.db.query.users.findFirst({
      where: eq(usersTable.id, id),
    });
    if (!target) throw modelNotFound('User', id);
    const r = await this.resets.reset(actor, target, body, client);
    return ok(
      r,
      r.method === 'link'
        ? 'Reset link sent.'
        : 'Password set. They must change it when they sign in.',
    );
  }
}
