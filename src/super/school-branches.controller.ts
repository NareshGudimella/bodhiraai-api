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
import { CurrentUser, Roles } from '../common/decorators/auth.decorators';
import { Client, type ClientInfo } from '../common/decorators/client.decorator';
import { AuditService } from '../cms/audit.service';
import { NoticeMail } from '../mail/notice-mail.service';
import { ok } from '../common/http/api-response';
import { laravelValidate } from '../common/http/laravel-validator';
import { Role, RoleGroups } from '../common/roles';
import { DB, type Db } from '../db/db';
import type { users } from '../db/types';
import {
  BRANCH_RULES,
  BranchesService,
  branchResource,
} from '../admin/branches.service';
import { SuperService } from './super.service';

const BRANCH_MODEL = 'App\\Models\\Branch';

/**
 * not in legacy: /api/v1/super/schools/:school/branches, an institution's
 * branches for the Super Admin, Accounts and Sales (Sales: its own institutions;
 * any other answers 404). 422 `direct_school` for Bodhira Direct.
 */
@Controller('super/schools/:school/branches')
@Roles(...RoleGroups.institutions)
export class SchoolBranchesController {
  constructor(
    private readonly sup: SuperService,
    private readonly branches: BranchesService,
    @Inject(DB) private readonly db: Db,
    private readonly audit: AuditService,
    private readonly notices: NoticeMail,
  ) {}

  @Get()
  async list(@CurrentUser() user: users, @Param('school') raw: string) {
    const school = await this.sup.findSchool(raw, user);
    return ok({
      max_branches: school.max_branches,
      branches: (await this.branches.list(school)).map(branchResource),
    });
  }

  /** not in legacy (2026-12-05): only the Super Admin creates and deletes branches. */
  @Roles(Role.SuperAdmin)
  @Post()
  async create(
    @CurrentUser() user: users,
    @Client() client: ClientInfo,
    @Param('school') raw: string,
    @Body() body: unknown,
  ) {
    const school = await this.sup.findSchool(raw, user);
    const data = await laravelValidate(this.db, body, BRANCH_RULES);
    const b = await this.branches.create(school, data);
    // not in legacy (2026-12-06): branch create/delete are audited.
    await this.audit.log(
      user,
      client,
      'branch.created',
      { type: BRANCH_MODEL, id: b.id },
      { school_id: Number(school.id), name: b.name },
    );
    void this.notices.branchCreated(school, b); // not in legacy (2026-12-19)
    return ok(branchResource(b), 'Branch created.');
  }

  @Get(':branch')
  async show(
    @CurrentUser() user: users,
    @Param('school') raw: string,
    @Param('branch') branch: string,
  ) {
    const school = await this.sup.findSchool(raw, user);
    return ok(branchResource(await this.branches.find(school, branch)));
  }

  @Patch(':branch')
  async update(
    @CurrentUser() user: users,
    @Param('school') raw: string,
    @Param('branch') rawBranch: string,
    @Body() body: unknown,
  ) {
    const school = await this.sup.findSchool(raw, user);
    const branch = await this.branches.find(school, rawBranch);
    const data = await laravelValidate(this.db, body, BRANCH_RULES);
    return ok(
      branchResource(await this.branches.update(branch, data)),
      'Branch updated.',
    );
  }

  @Post(':branch/toggle')
  @HttpCode(200)
  async toggle(
    @CurrentUser() user: users,
    @Param('school') raw: string,
    @Param('branch') branch: string,
  ) {
    const school = await this.sup.findSchool(raw, user);
    const b = await this.branches.toggle(
      await this.branches.find(school, branch),
    );
    return ok({ status: b.status }, 'Branch status toggled.');
  }

  @Roles(Role.SuperAdmin)
  @Delete(':branch')
  async remove(
    @CurrentUser() user: users,
    @Client() client: ClientInfo,
    @Param('school') raw: string,
    @Param('branch') branch: string,
  ) {
    const school = await this.sup.findSchool(raw, user);
    const b = await this.branches.find(school, branch);
    await this.branches.remove(b);
    await this.audit.log(
      user,
      client,
      'branch.deleted',
      { type: BRANCH_MODEL, id: b.id },
      { school_id: Number(school.id), name: b.name },
    ); // not in legacy (2026-12-06)
    return ok(null, 'Branch deleted.');
  }
}
