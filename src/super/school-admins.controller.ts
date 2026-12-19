import { PHONE_FORMAT, NEW_PASSWORD_RULES } from '../common/http/rules';
import {
  Body,
  Controller,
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
import type { users } from '../db/types';
import { assertNotDirect } from '../common/direct-school';
import { ok } from '../common/http/api-response';
import { laravelValidate } from '../common/http/laravel-validator';
import { RoleGroups } from '../common/roles';
import { DB, type Db } from '../db/db';
import {
  SchoolAdminsService,
  schoolAdminResource,
} from './school-admins.service';
import { NoticeMail } from '../mail/notice-mail.service';
import { SuperService } from './super.service';

const NO_ADMIN = 'have a School Admin';
const USER_MODEL = 'App\\Models\\User';

/** The /admin/users rules (AdminApiController::validateUser) for an admin account. */
const adminRules = (ignore?: bigint) => {
  const u = ignore ? `,${ignore}` : '';
  return {
    name: ['required', 'string', 'max:120'],
    // A School Admin signs in with the email, so it is required.
    email: ['required', 'email', 'max:160', `unique:users,email${u}`],
    phone: [
      'nullable',
      'string',
      'max:20',
      PHONE_FORMAT,
      `unique:users,phone${u}`,
    ],
    password: [
      ignore ? 'nullable' : 'required',
      'string',
      ...NEW_PASSWORD_RULES,
    ],
  };
};

/**
 * not in legacy: /api/v1/super/schools/:school/admins — the Super Admin
 * creates and manages a school's School Admin accounts. 404 for an unknown
 * school (or a user who isn't an admin of it), 422 `direct_school` for
 * Bodhira Direct.
 */
@Controller('super/schools/:school/admins')
@Roles(...RoleGroups.institutions)
export class SchoolAdminsController {
  constructor(
    private readonly sup: SuperService,
    private readonly admins: SchoolAdminsService,
    @Inject(DB) private readonly db: Db,
    private readonly audit: AuditService,
    private readonly notices: NoticeMail,
  ) {}

  @Get()
  async list(@CurrentUser() user: users, @Param('school') raw: string) {
    const school = await this.sup.findSchool(raw, user);
    return ok((await this.admins.list(school)).map(schoolAdminResource));
  }

  @Post()
  async create(
    @CurrentUser() user: users,
    @Client() client: ClientInfo,
    @Param('school') raw: string,
    @Body() body: unknown,
  ) {
    const school = await this.sup.findSchool(raw, user);
    assertNotDirect(school, NO_ADMIN);
    const data = await laravelValidate(this.db, body, adminRules());
    const u = await this.admins.create(school, data);
    // not in legacy (2026-12-06): School Admin accounts and the passwords set for them are audited.
    const subject = { type: USER_MODEL, id: u.id };
    await this.audit.log(user, client, 'school_admin.created', subject, {
      school_id: Number(school.id),
      email: u.email,
    });
    await this.audit.log(user, client, 'user.password_set', subject, {
      via: 'school_admin.created',
    });
    void this.notices.accountCreated(u, data.password as string); // not in legacy (2026-12-06)
    return ok(schoolAdminResource(u), 'School Admin created.');
  }

  @Patch(':user')
  async update(
    @CurrentUser() user: users,
    @Client() client: ClientInfo,
    @Param('school') raw: string,
    @Param('user') rawUser: string,
    @Body() body: unknown,
  ) {
    const school = await this.sup.findSchool(raw, user);
    assertNotDirect(school, NO_ADMIN);
    const target = await this.admins.find(school, rawUser);
    const data = await laravelValidate(this.db, body, adminRules(target.id));
    const u = await this.admins.update(target, data);
    const passwordSet =
      typeof data.password === 'string' && data.password !== '';
    // not in legacy (2026-12-06)
    const subject = { type: USER_MODEL, id: u.id };
    await this.audit.log(user, client, 'school_admin.updated', subject, {
      school_id: Number(school.id),
      fields: ['name', 'email', 'phone'].filter((k) => k in data),
      password_changed: passwordSet,
    });
    if (passwordSet)
      await this.audit.log(user, client, 'user.password_set', subject, {
        via: 'school_admin.updated',
      });
    return ok(schoolAdminResource(u), 'School Admin updated.');
  }

  @Post(':user/toggle')
  @HttpCode(200)
  async toggle(
    @CurrentUser() user: users,
    @Param('school') raw: string,
    @Param('user') rawUser: string,
  ) {
    const school = await this.sup.findSchool(raw, user);
    assertNotDirect(school, NO_ADMIN);
    const u = await this.admins.toggle(await this.admins.find(school, rawUser));
    return ok({ status: u.status }, 'School Admin status toggled.');
  }
}
