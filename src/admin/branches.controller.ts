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
import { forbidden } from '../common/http/laravel';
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
    return ok({
      max_branches: school.max_branches,
      branches: (await this.branches.list(school)).map(branchResource),
    });
  }

  @Post()
  async create(@CurrentUser() admin: users, @Body() body: unknown) {
    const school = await this.school(admin);
    const data = await laravelValidate(this.db, body, BRANCH_RULES);
    return ok(
      branchResource(await this.branches.create(school, data)),
      'Branch created.',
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

  @Delete(':branch')
  async remove(@CurrentUser() admin: users, @Param('branch') raw: string) {
    const school = await this.school(admin);
    await this.branches.remove(await this.branches.find(school, raw));
    return ok(null, 'Branch deleted.');
  }
}
