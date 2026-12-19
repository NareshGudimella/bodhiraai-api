import { PHONE_FORMAT } from '../common/http/rules';
import { Body, Controller, Get, HttpCode, Inject, Post } from '@nestjs/common';
import { and, eq, or } from 'drizzle-orm';
import { maskEmail, maskPhone } from '../auth/student-invite.service';
import { userResource } from '../auth/user.resource';
import { CurrentUser, Roles } from '../common/decorators/auth.decorators';
import { RateLimit } from '../common/decorators/rate-limit';
import { ok } from '../common/http/api-response';
import { iso8601 } from '../common/http/laravel';
import { laravelValidate } from '../common/http/laravel-validator';
import { Role } from '../common/roles';
import { DB, type Db } from '../db/db';
import { asc } from '../db/helpers';
import {
  parent_contact_requests,
  parent_student,
  users as usersTable,
} from '../db/schema';
import type { users } from '../db/types';
import { NotificationService } from '../notification/notification.service';
import { signedFileUrl } from '../storage/file-url';

/**
 * not in legacy (2026-12-05): a student's first-sign-in onboarding (profile, language and
 * appearance use /me/profile, /me/locale and /me/preferences; this adds the parent contact).
 */
@Controller('me/onboarding')
@Roles(Role.Student)
export class OnboardingController {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly notifications: NotificationService,
  ) {}

  @Get()
  async show(@CurrentUser() user: users) {
    const parents = await this.db
      .select({
        name: usersTable.name,
        email: usersTable.email,
        phone: usersTable.phone,
        relation: parent_student.relation,
      })
      .from(parent_student)
      .innerJoin(usersTable, eq(usersTable.id, parent_student.parent_id))
      .where(eq(parent_student.student_id, user.id))
      .orderBy(asc(parent_student.id));
    const request = await this.db.query.parent_contact_requests.findFirst({
      where: and(
        eq(parent_contact_requests.student_id, user.id),
        eq(parent_contact_requests.status, 'pending'),
      ),
    });
    return ok({
      profile: {
        name: user.name,
        dob: user.dob ? user.dob.toISOString().slice(0, 10) : null,
        gender: user.gender,
        avatar: signedFileUrl(user.avatar),
      },
      locale: user.locale,
      preferences: user.preferences ?? {},
      parents: parents.map((p) => ({
        name: p.name,
        relation: p.relation,
        phone_masked: maskPhone(p.phone),
        email_masked: maskEmail(p.email),
      })),
      parent_request: request
        ? {
            name: request.name,
            phone: request.phone,
            email: request.email,
            relation: request.relation,
            created_at: iso8601(request.created_at),
          }
        : null,
    });
  }

  /** Saves (replacing any pending one) a parent contact and tells the school. */
  @Post('parent')
  @HttpCode(200)
  @RateLimit(10, 'user')
  async parent(@CurrentUser() user: users, @Body() body: unknown) {
    const data = await laravelValidate(this.db, body, {
      name: ['required', 'string', 'max:120'],
      phone: [
        'required_without:email',
        'nullable',
        'string',
        'max:20',
        PHONE_FORMAT,
      ],
      email: ['required_without:phone', 'nullable', 'email', 'max:160'],
      relation: ['nullable', 'string', 'max:30'],
    });
    const now = new Date();
    const values = {
      name: data.name as string,
      phone: (data.phone as string | null) ?? null,
      email: (data.email as string | null) ?? null,
      relation: (data.relation as string | null) ?? null,
    };
    const [row] = await this.db
      .insert(parent_contact_requests)
      .values({
        student_id: user.id,
        ...values,
        created_at: now,
        updated_at: now,
      })
      .onConflictDoUpdate({
        target: parent_contact_requests.student_id,
        targetWhere: eq(parent_contact_requests.status, 'pending'),
        set: { ...values, created_at: now, updated_at: now },
      })
      .returning();
    // The school's admins and the manager of the student's branch.
    if (user.school_id) {
      const staff = await this.db
        .select({ id: usersTable.id })
        .from(usersTable)
        .where(
          and(
            eq(usersTable.school_id, user.school_id),
            eq(usersTable.status, 'active'),
            or(
              eq(usersTable.role, Role.Admin),
              user.branch_id
                ? and(
                    eq(usersTable.role, Role.BranchManager),
                    eq(usersTable.branch_id, user.branch_id),
                  )
                : undefined,
            ),
          ),
        );
      await this.notifications.notifyMany(
        staff.map((s) => s.id),
        'ParentContactAdded',
        {
          type: 'parent_contact.added',
          icon: '👪',
          title: 'Parent contact added',
          body: `${user.name} added a parent contact`,
          meta: { student_id: Number(user.id), request_id: Number(row.id) },
          url: `${(process.env.WEB_URL ?? 'http://localhost:3000').replace(/\/$/, '')}/app/students/${user.public_id}`,
        },
      );
    }
    return ok(
      {
        name: row.name,
        phone: row.phone,
        email: row.email,
        relation: row.relation,
        created_at: iso8601(row.created_at),
      },
      'Parent contact saved.',
    );
  }

  @Post('complete')
  @HttpCode(200)
  async complete(@CurrentUser() user: users) {
    const [row] = await this.db
      .update(usersTable)
      .set({ onboarded_at: user.onboarded_at ?? new Date() })
      .where(eq(usersTable.id, user.id))
      .returning();
    const withSchool = await this.db.query.users.findFirst({
      where: eq(usersTable.id, row.id),
      with: { schools: true, branches: true },
    });
    return ok(userResource(withSchool!), 'Onboarding complete.');
  }
}
