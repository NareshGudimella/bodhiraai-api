import { Body, Controller, Get, Inject, Patch } from '@nestjs/common';
import { and, eq, isNull } from 'drizzle-orm';
import { AuditService } from '../cms/audit.service';
import { CurrentUser, Roles } from '../common/decorators/auth.decorators';
import { Client, type ClientInfo } from '../common/decorators/client.decorator';
import { ok } from '../common/http/api-response';
import { forbidden, iso8601 } from '../common/http/laravel';
import { laravelValidate } from '../common/http/laravel-validator';
import { PHONE_FORMAT } from '../common/http/rules';
import { Role } from '../common/roles';
import { DB, type Db } from '../db/db';
import { schools } from '../db/schema';
import type { users } from '../db/types';
import { signedFileUrl } from '../storage/file-url';
import { adminLoginAsEnabled } from './login-as';

/** The contact details an institution admin may change; name, code, plan and limits stay with Bodhira. */
const CONTACT_RULES = {
  email: ['nullable', 'email', 'max:160'],
  phone: ['nullable', 'string', 'max:20', PHONE_FORMAT],
  address: ['nullable', 'string', 'max:255'],
  city: ['nullable', 'string', 'max:80'],
  state: ['nullable', 'string', 'max:80'],
  country: ['nullable', 'string', 'max:80'],
};

/**
 * not in legacy (2026-11-29): the institution admin's own institution (Settings →
 * Institution). Reads the profile; edits only the contact details and address.
 * Every change is audited (`school.contact_updated`).
 */
@Controller('admin/school')
@Roles(Role.Admin)
export class InstitutionController {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly audit: AuditService,
  ) {}

  private async school(admin: users) {
    const s = admin.school_id
      ? await this.db.query.schools.findFirst({
          where: and(
            eq(schools.id, admin.school_id),
            isNull(schools.deleted_at),
          ),
        })
      : null;
    if (!s) throw forbidden();
    return s;
  }

  @Get()
  async show(@CurrentUser() admin: users) {
    const s = await this.school(admin);
    return ok({
      id: s.id,
      name: s.name,
      code: s.code,
      email: s.email,
      phone: s.phone,
      address: s.address,
      city: s.city,
      state: s.state,
      country: s.country,
      logo: signedFileUrl(s.logo),
      plan: s.plan,
      status: s.status,
      plan_expires_at: iso8601(s.plan_expires_at),
      max_students: s.max_students,
      max_teachers: s.max_teachers,
      max_branches: s.max_branches,
      ai_daily_token_limit: s.ai_daily_token_limit,
      admin_login_as: adminLoginAsEnabled(s),
      created_at: iso8601(s.created_at),
    });
  }

  @Patch()
  async update(
    @CurrentUser() admin: users,
    @Body() body: unknown,
    @Client() client: ClientInfo,
  ) {
    const s = await this.school(admin);
    const data = await laravelValidate(this.db, body, CONTACT_RULES);
    const set: Record<string, string | null> = {};
    for (const k of Object.keys(CONTACT_RULES))
      if (k in data) set[k] = ((data[k] as string | null) ?? '').trim() || null;
    const changed = Object.fromEntries(
      Object.entries(set).filter(
        ([k, v]) => (s as Record<string, unknown>)[k] !== v,
      ),
    );
    if (Object.keys(changed).length) {
      await this.db
        .update(schools)
        .set({ ...changed, updated_at: new Date() })
        .where(eq(schools.id, s.id));
      await this.audit.log(
        admin,
        client,
        'school.contact_updated',
        { type: 'App\\Models\\School', id: s.id },
        changed,
      );
    }
    return ok(null, 'Institution details saved.');
  }
}
