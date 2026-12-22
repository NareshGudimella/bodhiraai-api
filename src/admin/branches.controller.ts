import { TokenService } from '../auth/token.service';
import { AuditService } from '../cms/audit.service';
import { Client, type ClientInfo } from '../common/decorators/client.decorator';
import { RateLimit } from '../common/decorators/rate-limit';
import { ApiException } from '../common/http/api.exception';
import { issueImpersonation } from '../super/impersonation.controller';
import { NoticeMail } from '../mail/notice-mail.service';
import { adminLoginAsEnabled } from './login-as';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
} from '@nestjs/common';
import { and, eq, isNull } from 'drizzle-orm';
import { CurrentUser, Roles } from '../common/decorators/auth.decorators';
import { ok } from '../common/http/api-response';
import { forbidden, modelNotFound, routeId } from '../common/http/laravel';
import { laravelValidate } from '../common/http/laravel-validator';
import { Role } from '../common/roles';
import { DB, type Db } from '../db/db';
import { schools } from '../db/schema';
import type { users } from '../db/types';
import {
  BRANCH_RULES,
  BranchesService,
  branchResource,
} from './branches.service';

const superOnly = (m: string) => new ApiException(m, 403, 'super_admin_only');

/**
 * not in legacy: /api/v1/admin/branches, the institution admin's branches
 * (a branch manager has no access). 422 `direct_school` for Bodhira Direct.
 */
@Controller('admin/branches')
@Roles(Role.Admin)
export class BranchesController {
  constructor(
    private readonly branches: BranchesService,
    @Inject(DB) private readonly db: Db,
    private readonly tokens: TokenService,
    private readonly audit: AuditService,
    private readonly notices: NoticeMail,
  ) {}

  private async school(admin: users) {
    const school = admin.school_id
      ? await this.db.query.schools.findFirst({
          where: and(
            eq(schools.id, admin.school_id),
            isNull(schools.deleted_at),
          ),
        })
      : null;
    if (!school) throw forbidden();
    return school;
  }

  @Get()
  async list(@CurrentUser() admin: users) {
    const school = await this.school(admin);
    const list = await this.branches.list(school);
    const { managers, unassigned } = await this.branches.overview(
      school,
      list.map((b) => b.id),
    );
    return ok({
      max_branches: school.max_branches,
      branches: list.map((b) => ({
        ...branchResource(b),
        // not in legacy (2026-11-29).
        managers: managers.filter((m) => m.branch_id === b.id),
      })),
      unassigned, // not in legacy (2026-11-29)
      login_as: adminLoginAsEnabled(school), // not in legacy (2026-11-29)
    });
  }

  /**
   * not in legacy (2026-12-22): branches are added by the institution's own admin
   * (the Super Admin no longer can). The plan's max_branches still applies.
   */
  @Post()
  async create(
    @CurrentUser() admin: users,
    @Client() client: ClientInfo,
    @Body() body: unknown,
  ) {
    const school = await this.school(admin);
    const data = await laravelValidate(this.db, body, BRANCH_RULES);
    const b = await this.branches.create(school, data);
    await this.audit.log(
      admin,
      client,
      'branch.created',
      { type: 'App\\Models\\Branch', id: b.id },
      { school_id: Number(school.id), name: b.name },
    );
    void this.notices.branchCreated(school, b);
    return ok(branchResource(b), 'Branch created.');
  }

  /**
   * not in legacy (2026-11-29): "Login as" one of the institution's branch managers,
   * when a super admin has allowed it for this institution. Same 1-hour, audited token
   * as the super admin's.
   */
  @Post('managers/:user/impersonate')
  @HttpCode(200)
  @RateLimit(20, 'user')
  async impersonate(
    @CurrentUser() admin: users,
    @Param('user') raw: string,
    @Client() client: ClientInfo,
  ) {
    const school = await this.school(admin);
    if (!adminLoginAsEnabled(school))
      throw new ApiException(
        'Login as is not enabled for your institution. Ask the Bodhira team.',
        403,
        'login_as_disabled',
      );
    return ok(
      await issueImpersonation(
        this.db,
        this.tokens,
        this.audit,
        admin,
        routeId(raw, 'User'),
        client,
        (target) => {
          // Anyone else 404s, so other accounts can't be probed.
          if (
            target.school_id !== school.id ||
            (target.role as Role) !== Role.BranchManager
          )
            throw modelNotFound('User', target.id);
        },
      ),
    );
  }

  @Get(':branch')
  async show(@CurrentUser() admin: users, @Param('branch') raw: string) {
    const school = await this.school(admin);
    return ok(branchResource(await this.branches.find(school, raw)));
  }

  @Patch(':branch')
  async update(
    @CurrentUser() admin: users,
    @Param('branch') raw: string,
    @Body() body: unknown,
  ) {
    const school = await this.school(admin);
    const branch = await this.branches.find(school, raw);
    const data = await laravelValidate(this.db, body, BRANCH_RULES);
    return ok(
      branchResource(await this.branches.update(branch, data)),
      'Branch updated.',
    );
  }

  @Post(':branch/toggle')
  @HttpCode(200)
  async toggle(@CurrentUser() admin: users, @Param('branch') raw: string) {
    const school = await this.school(admin);
    const b = await this.branches.toggle(await this.branches.find(school, raw));
    return ok({ status: b.status }, 'Branch status toggled.');
  }

  /** not in legacy (2026-12-05): deleting is as sensitive as creating, so the Super Admin alone. */
  @Delete(':branch')
  remove() {
    throw superOnly('Branches are removed by Bodhira. Contact support.');
  }
}
