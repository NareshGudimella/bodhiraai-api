import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { and, eq, inArray, or } from 'drizzle-orm';
import { hashPassword } from '../auth/password';
import { clearVerification } from '../auth/verification-reset';
import { TokenService } from '../auth/token.service';
import { CurrentUser, Roles } from '../common/decorators/auth.decorators';
import { Client, type ClientInfo } from '../common/decorators/client.decorator';
import { ok } from '../common/http/api-response';
import { iso8601, modelNotFound, routeId } from '../common/http/laravel';
import { laravelValidate } from '../common/http/laravel-validator';
import { pageFrom, pageMeta } from '../common/http/paginate';
import { NEW_PASSWORD_RULES, PHONE_FORMAT } from '../common/http/rules';
import { Role, roleLabel, STAFF_ROLES } from '../common/roles';
import { AuditService } from '../cms/audit.service';
import { DB, type Db } from '../db/db';
import { asc, containsCi, myDesc } from '../db/helpers';
import { users as usersTable } from '../db/schema';
import type { users } from '../db/types';
import { NoticeMail } from '../mail/notice-mail.service';

const STAFF = STAFF_ROLES.join(',');
const USER_MODEL = 'App\\Models\\User';

const staffRules = (ignore?: bigint) => {
  const u = ignore ? `,${ignore}` : '';
  return {
    name: ['required', 'string', 'max:120'],
    // Staff sign in with the email, so it is required.
    email: ['required', 'email', 'max:160', `unique:users,email${u}`],
    phone: [
      'nullable',
      'string',
      'max:20',
      PHONE_FORMAT,
      `unique:users,phone${u}`,
    ],
    role: ['required', `in:${STAFF}`],
    password: [
      ignore ? 'nullable' : 'required',
      'string',
      ...NEW_PASSWORD_RULES,
    ],
  };
};

export const staffResource = (u: users) => ({
  id: u.id,
  public_id: u.public_id,
  name: u.name,
  email: u.email,
  phone: u.phone,
  role: u.role,
  role_label: roleLabel(u.role),
  status: u.status,
  last_login_at: iso8601(u.last_login_at),
  created_at: iso8601(u.created_at),
});

/**
 * not in legacy (docs/roles-contract.md): /api/v1/super/staff, the platform staff
 * accounts (content_manager, cms_manager, sales, accounts, seo), managed by the Super Admin only.
 * Every create, update and toggle is audited (`staff.*`); a password is never logged.
 */
@Controller('super/staff')
@Roles(Role.SuperAdmin)
export class StaffController {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly tokens: TokenService,
    private readonly audit: AuditService,
    private readonly notices: NoticeMail,
  ) {}

  private async find(raw: string) {
    const id = routeId(raw, 'User');
    const u = await this.db.query.users.findFirst({
      where: and(
        eq(usersTable.id, id),
        inArray(usersTable.role, [...STAFF_ROLES]),
      ),
    });
    if (!u) throw modelNotFound('User', id);
    return u;
  }

  @Get()
  async list(@Query() query: Record<string, unknown>) {
    const data = await laravelValidate(this.db, query, {
      role: ['nullable', `in:${STAFF}`],
      q: ['nullable', 'string', 'max:120'],
      per_page: ['nullable', 'integer', 'min:1', 'max:100'],
    });
    const perPage = data.per_page ? Number(data.per_page) : 25;
    const page = pageFrom(query.page);
    const q = data.q as string | null | undefined;
    const where = and(
      data.role
        ? eq(usersTable.role, data.role as string)
        : inArray(usersTable.role, [...STAFF_ROLES]),
      q
        ? or(containsCi(usersTable.name, q), containsCi(usersTable.email, q))
        : undefined,
    );
    const [items, total] = await Promise.all([
      this.db.query.users.findMany({
        where,
        orderBy: [myDesc(usersTable.created_at), asc(usersTable.id)],
        offset: (page - 1) * perPage,
        limit: perPage,
      }),
      this.db.$count(usersTable, where),
    ]);
    return ok(items.map(staffResource), null, pageMeta(page, perPage, total));
  }

  @Post()
  async create(
    @CurrentUser() actor: users,
    @Client() client: ClientInfo,
    @Body() body: unknown,
  ) {
    const data = await laravelValidate(this.db, body, staffRules());
    const now = new Date();
    const [row] = await this.db
      .insert(usersTable)
      .values({
        school_id: null,
        name: data.name as string,
        email: data.email as string,
        phone: (data.phone as string | null) ?? null,
        role: data.role as string,
        status: 'active',
        password: await hashPassword(data.password as string),
        // not in legacy (2026-12-06): a password set by someone else is temporary: changed at next sign-in.
        must_change_password: true,
        created_at: now,
        updated_at: now,
      })
      .returning();
    await this.audit.log(
      actor,
      client,
      'staff.created',
      { type: USER_MODEL, id: row.id },
      { role: row.role, email: row.email },
    );
    await this.audit.log(
      actor,
      client,
      'user.password_set',
      { type: USER_MODEL, id: row.id },
      { via: 'staff.created' },
    ); // not in legacy (2026-12-06)
    void this.notices.accountCreated(row, data.password as string); // not in legacy (2026-12-06)
    return ok(staffResource(row), 'Staff account created.');
  }

  @Get(':user')
  async show(@Param('user') raw: string) {
    return ok(staffResource(await this.find(raw)));
  }

  @Patch(':user')
  async update(
    @CurrentUser() actor: users,
    @Client() client: ClientInfo,
    @Param('user') raw: string,
    @Body() body: unknown,
  ) {
    const target = await this.find(raw);
    const data = await laravelValidate(this.db, body, staffRules(target.id));
    const newPassword =
      typeof data.password === 'string' && data.password !== '';
    const [row] = await this.db
      .update(usersTable)
      .set({
        name: data.name as string,
        email: data.email as string,
        phone: (data.phone as string | null) ?? null,
        role: data.role as string,
        ...clearVerification(target, data), // not in legacy (2026-12-06)
        ...(newPassword && {
          password: await hashPassword(data.password as string),
          must_change_password: true, // not in legacy (2026-12-06)
        }),
        updated_at: new Date(),
      })
      .where(eq(usersTable.id, target.id))
      .returning();
    // security: a new password or role ends every session of the account.
    if (newPassword || row.role !== target.role)
      await this.tokens.revokeAllForUser(target.id);
    await this.audit.log(
      actor,
      client,
      'staff.updated',
      { type: USER_MODEL, id: row.id },
      {
        role: row.role,
        previous_role: target.role,
        password_changed: newPassword,
      },
    );
    if (newPassword)
      await this.audit.log(
        actor,
        client,
        'user.password_set',
        { type: USER_MODEL, id: row.id },
        { via: 'staff.updated' },
      ); // not in legacy (2026-12-06)
    return ok(staffResource(row), 'Staff account updated.');
  }

  @Post(':user/toggle')
  @HttpCode(200)
  async toggle(
    @CurrentUser() actor: users,
    @Client() client: ClientInfo,
    @Param('user') raw: string,
  ) {
    const target = await this.find(raw);
    const [row] = await this.db
      .update(usersTable)
      .set({
        status: target.status === 'active' ? 'inactive' : 'active',
        updated_at: new Date(),
      })
      .where(eq(usersTable.id, target.id))
      .returning();
    // security: a deactivated account is signed out everywhere, video sessions too.
    if (row.status !== 'active') {
      await this.tokens.revokeAllForUser(target.id);
      await this.tokens.revokeVideoSessions(target.id);
    }
    await this.audit.log(
      actor,
      client,
      'staff.toggled',
      { type: USER_MODEL, id: row.id },
      { status: row.status },
    );
    return ok({ status: row.status }, 'Staff status toggled.');
  }
}
