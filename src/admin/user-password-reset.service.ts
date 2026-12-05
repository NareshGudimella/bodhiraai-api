import { Inject, Injectable } from '@nestjs/common';
import { and, eq, inArray } from 'drizzle-orm';
import { maskEmail } from '../auth/student-invite.service';
import { PasswordResetService } from '../auth/password-reset.service';
import { hashPassword } from '../auth/password';
import { TokenService } from '../auth/token.service';
import { AuditService } from '../cms/audit.service';
import type { ClientInfo } from '../common/decorators/client.decorator';
import { ApiException } from '../common/http/api.exception';
import { forbidden } from '../common/http/laravel';
import { laravelValidate } from '../common/http/laravel-validator';
import { NEW_PASSWORD_RULES } from '../common/http/rules';
import { Role } from '../common/roles';
import { DB, type Db } from '../db/db';
import {
  class_student,
  class_subject,
  classes,
  parent_student,
  users as usersTable,
} from '../db/schema';
import type { users } from '../db/types';
import { strRandom } from '../storage/laravel-str';

/**
 * not in legacy (2026-12-05): staff reset another account's password.
 * Who may reset whom (anything else is 403, other schools included):
 * - super_admin: an institution admin or branch manager (of any school);
 * - admin: a student or parent of its school; branch_manager: the same within its branch;
 * - teacher: students of the classes it teaches and the parents linked to them.
 */
@Injectable()
export class UserPasswordResetService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly resets: PasswordResetService,
    private readonly tokens: TokenService,
    private readonly audit: AuditService,
  ) {}

  /** The students in classes this teacher teaches (class teacher or a subject's teacher). */
  private async taughtStudents(teacher: users) {
    const owned = await this.db
      .select({ id: classes.id })
      .from(classes)
      .where(eq(classes.class_teacher_id, teacher.id));
    const assigned = await this.db
      .select({ id: class_subject.class_id })
      .from(class_subject)
      .where(eq(class_subject.teacher_id, teacher.id));
    const ids = [...new Set([...owned, ...assigned].map((c) => c.id))];
    if (!ids.length) return [];
    const rows = await this.db
      .select({ id: class_student.student_id })
      .from(class_student)
      .where(inArray(class_student.class_id, ids));
    return rows.map((r) => r.id);
  }

  async allowed(actor: users, t: users): Promise<boolean> {
    const role = t.role as Role;
    switch (actor.role as Role) {
      case Role.SuperAdmin:
        return (
          t.school_id !== null &&
          (role === Role.Admin || role === Role.BranchManager)
        );
      case Role.Admin:
      case Role.BranchManager: {
        if (actor.school_id === null || t.school_id !== actor.school_id)
          return false;
        if (role !== Role.Student && role !== Role.Parent) return false;
        return (
          (actor.role as Role) !== Role.BranchManager ||
          (actor.branch_id !== null && t.branch_id === actor.branch_id)
        );
      }
      case Role.Teacher: {
        if (actor.school_id === null || t.school_id !== actor.school_id)
          return false;
        const students = await this.taughtStudents(actor);
        if (!students.length) return false;
        if (role === Role.Student) return students.includes(t.id);
        if (role !== Role.Parent) return false;
        const link = await this.db
          .select({ id: parent_student.id })
          .from(parent_student)
          .where(
            and(
              eq(parent_student.parent_id, t.id),
              inArray(parent_student.student_id, students),
            ),
          )
          .limit(1);
        return link.length > 0;
      }
      default:
        return false;
    }
  }

  async reset(actor: users, t: users, body: unknown, client: ClientInfo) {
    if (!(await this.allowed(actor, t))) throw forbidden();
    if (t.status === 'invited')
      throw new ApiException(
        'This person has not accepted their invite yet. Resend the invite instead.',
        422,
        'invited',
      );
    const method = (body as { method?: unknown } | null)?.method;
    const now = new Date();
    let sentTo: string | null = null;
    if (method === 'link') {
      if (!t.email)
        throw new ApiException(
          'This account has no email address. Set a new password instead.',
          422,
          'no_email',
        );
      await this.resets.sendFor(t.id);
      sentTo = maskEmail(t.email);
    } else if (method === 'set') {
      const { password } = (await laravelValidate(this.db, body, {
        password: ['required', 'string', ...NEW_PASSWORD_RULES],
      })) as { password: string };
      await this.db
        .update(usersTable)
        .set({
          password: await hashPassword(password),
          must_change_password: true,
          remember_token: strRandom(60),
          updated_at: now,
        })
        .where(eq(usersTable.id, t.id));
    } else {
      throw new ApiException(
        'Choose how to reset the password.',
        422,
        'method',
        {
          method: ['The method must be link or set.'],
        },
      );
    }
    await this.tokens.revokeAllForUser(t.id);
    await this.tokens.revokeVideoSessions(t.id);
    // The password itself is never logged.
    await this.audit.log(
      actor,
      client,
      'user.password_reset',
      { type: 'App\\Models\\User', id: t.id },
      { method },
    );
    return {
      method,
      sent_to: sentTo,
      must_change_password: method === 'set',
    };
  }
}
