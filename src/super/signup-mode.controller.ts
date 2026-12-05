import { Body, Controller, Get, Put, Inject } from '@nestjs/common';
import {
  SIGNUP_MODES,
  SignupModeService,
  type SignupMode,
} from '../billing/signup-mode.service';
import { AuditService } from '../cms/audit.service';
import { Client, type ClientInfo } from '../common/decorators/client.decorator';
import { CurrentUser, Roles } from '../common/decorators/auth.decorators';
import { ok } from '../common/http/api-response';
import { laravelValidate } from '../common/http/laravel-validator';
import { Role } from '../common/roles';
import { DB, type Db } from '../db/db';
import type { users } from '../db/types';

/**
 * not in legacy (2026-12-03): /api/v1/super/signup-mode, the PMS switch between
 * a free trial and direct payment for students who sign up from the pricing
 * page. Super admins only, audited like the integrations.
 */
@Controller('super/signup-mode')
@Roles(Role.SuperAdmin)
export class SignupModeController {
  constructor(
    private readonly signup: SignupModeService,
    private readonly audit: AuditService,
    @Inject(DB) private readonly db: Db,
  ) {}

  @Get()
  async show() {
    return ok(await this.signup.view());
  }

  @Put()
  async update(
    @Body() body: unknown,
    @CurrentUser() user: users,
    @Client() client: ClientInfo,
  ) {
    const data = await laravelValidate(this.db, body, {
      mode: ['required', `in:${SIGNUP_MODES.join(',')}`],
    });
    const view = await this.signup.set(data.mode as SignupMode, user.id);
    await this.audit.log(user, client, 'signup_mode.updated', null, {
      mode: view.mode,
    });
    return ok(
      view,
      view.mode === 'direct'
        ? 'New students now pay at sign-up.'
        : 'New students now start with a free trial.',
    );
  }
}
