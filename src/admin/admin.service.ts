import { Inject, Injectable } from '@nestjs/common';
import { insertWithSlug, SLUG_WORD, uniqueViolation } from '../common/slug';
import { assertSeatFree, seatsUsed } from '../common/seats';
import { directSchoolId, individualSchool } from '../common/direct-school';
import {
  and,
  eq,
  gte,
  inArray,
  sql,
  isNull,
  lt,
  ne,
  or,
  type AnyColumn,
  type SQL,
} from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { hashPassword } from '../auth/password';
import { clearVerification } from '../auth/verification-reset';
import { ApiException, ValidationFailed } from '../common/http/api.exception';
import {
  dateString,
  diffForHumans,
  forbidden,
  parseLaravelDate,
} from '../common/http/laravel';
import { Role, RoleGroups, roleLabel } from '../common/roles';
import { resolveIndividualPlan, startTrial } from '../billing/trial';
import { DB, type Db } from '../db/db';
import {
  asc,
  containsCi,
  countOf,
  desc,
  myAsc,
  myDesc,
  outer,
} from '../db/helpers';
import {
  assignments,
  attendance,
  chapters,
  class_student,
  class_subject,
  classes as classesTable,
  lesson_progress,
  quiz_attempts,
  school_syllabus,
  study_notes,
  syllabi,
  live_classes,
  notifications,
  personal_access_tokens,
  sessions,
  subscriptions,
  video_sessions,
  branches as branchesTable,
  schools,
  subjects as subjectsTable,
  users as usersTable,
} from '../db/schema';
import type { users } from '../db/types';
import { classLabel } from '../teacher/teacher.service';
import { TokenService } from '../auth/token.service';
import { NoticeMail } from '../mail/notice-mail.service';
import { RosterService } from '../teacher/roster.service';
import { signedFileUrl } from '../storage/file-url';
import { analyticsInsights } from './analytics-insights';
import { gradeOrder } from './branches.service';

const MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];
/** Carbon format('M j'). */
export const monthDay = (d: Date) =>
  `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
/** Today's UTC date, `days` ago, as a DATE value. */
export const dayAgo = (days: number) => {
  const d = new Date(`${dateString(new Date())}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d;
};

const pct = (n: number, total: number) =>
  total > 0 ? Math.round((n / total) * 100) : 0;
/** `col = v`, or `col IS NULL` for null (Laravel's `where(col, null)`). */
export const eqOrNull = (col: AnyColumn, v: unknown): SQL =>
  v === null || v === undefined ? isNull(col) : eq(col, v);

/** One UTC day as a [start, end) range (whereDate). */
export const onDay = (col: AnyColumn, d: Date) =>
  and(gte(col, d), lt(col, new Date(d.getTime() + 86_400_000)))!;

/**
 * The users an admin manages: their school's. A super admin (no school) acts on
 * the users with no school, like legacy, plus (not in legacy) the members of
 * Bodhira Direct, the default school, which the Super Admin runs.
 */
export const adminUsers = (admin: users): SQL =>
  isBranchManager(admin)
    ? // not in legacy: a branch manager sees the students, teachers and parents of its branch only.
      and(
        eq(usersTable.school_id, admin.school_id ?? -1n),
        eq(usersTable.branch_id, branchOf(admin)),
        inArray(usersTable.role, USER_ROLES),
      )!
    : admin.school_id !== null
      ? eq(usersTable.school_id, admin.school_id)
      : admin.role === (Role.SuperAdmin as string)
        ? individualSchool(usersTable.school_id)
        : isNull(usersTable.school_id);

/** not in legacy: a branch_manager (always tied to one branch of its institution). */
export const isBranchManager = (u: { role: string }) =>
  u.role === (Role.BranchManager as string);
/** A branch manager's branch; -1 (matches nothing) if it has none. */
const branchOf = (u: { branch_id: bigint | null }) => u.branch_id ?? -1n;

/** The classes an admin manages: the school's (for a branch manager, its branch's). classes.school_id is NOT NULL. */
export const adminClasses = (admin: users): SQL =>
  and(
    eq(classesTable.school_id, classSchool(admin.school_id)),
    isBranchManager(admin)
      ? eq(classesTable.branch_id, branchOf(admin))
      : undefined,
  )!;

/** guardSameSchool for a user, letting a super admin manage Bodhira Direct members too (adminUsers). */
export async function guardSameSchoolUser(
  db: Db,
  admin: users,
  user: { school_id: bigint | null; branch_id: bigint | null; role: string },
) {
  if (
    admin.school_id === null &&
    admin.role === (Role.SuperAdmin as string) &&
    user.school_id !== null &&
    user.school_id === (await directSchoolId(db))
  )
    return;
  guardSameSchool(admin, user);
  if (isBranchManager(admin) && !USER_ROLES.includes(user.role as Role))
    throw forbidden();
}

/** `$model->school_id !== $admin->school_id` → 403 (null matches null, like PHP). */
export function guardSameSchool(
  admin: users,
  model: { school_id: bigint | null; branch_id?: bigint | null },
) {
  if (model.school_id !== admin.school_id) {
    throw new ApiException('Resource belongs to a different school.', 403);
  }
  // not in legacy: a branch manager reaches its own branch only (a missing
  // branch_id on `model` never matches, so a caller that forgets it fails closed).
  if (isBranchManager(admin) && model.branch_id !== admin.branch_id) {
    throw new ApiException('Resource belongs to a different branch.', 403);
  }
}

/**
 * classes.school_id is NOT NULL: for a super admin (no school) Laravel's
 * `where('school_id', null)` matches nothing, so match an impossible id.
 */
function classSchool(sid: bigint | null) {
  return sid ?? -1n;
}

/** DATE value for a validated date string. */
const dateValue = (v: unknown) =>
  typeof v === 'string'
    ? new Date(
        `${parseLaravelDate(v)!.stored.toISOString().slice(0, 10)}T00:00:00Z`,
      )
    : null;

/** Roles a school admin may create and re-assign (legacy `Rule::in`); a branch manager manages these. */
export const USER_ROLES = [Role.Student, Role.Teacher, Role.Parent];
/** not in legacy: an institution admin also manages its branch managers. */
export const EDITABLE_ROLES = [...USER_ROLES, Role.BranchManager];

/** The role a user being edited is locked to, if any (admins and staff keep theirs; a branch manager too). */
export const lockedRoleOf = (target: { role: string }) =>
  USER_ROLES.includes(target.role as Role) ? undefined : target.role;

/** Staff who add Bodhira Direct students and link their parents (no school of their own). */
export const isDirectStaff = (u: { role: string }) =>
  (RoleGroups.direct as string[]).includes(u.role);

/** The columns of a branch shown on a user or class. */
export const BRANCH_REF = {
  id: true,
  public_id: true,
  name: true,
  code: true,
} as const;

/** Port of App\Services\AdminService (school admin; super admins act on school_id NULL). */
@Injectable()
export class AdminService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly roster: RosterService,
    private readonly tokens: TokenService,
    private readonly notices?: NoticeMail, // optional: unit tests build the service by hand
  ) {}

  /** The school's student ids as a SQL subquery (not in legacy, 2026-11-29: shared with the academics numbers). */
  schoolStudentIds(admin: users): SQL {
    return sql`${this.schoolStudents(admin)}`;
  }

  private schoolStudents(admin: users) {
    return this.db
      .select({ id: usersTable.id })
      .from(usersTable)
      .where(and(adminUsers(admin), eq(usersTable.role, Role.Student)))
      .orderBy(asc(usersTable.id));
  }

  async dashboard(admin: users) {
    const sid = admin.school_id;
    const school = sid
      ? await this.db.query.schools.findFirst({ where: eq(schools.id, sid) })
      : null;
    const count = (role: Role) =>
      this.db.$count(
        usersTable,
        and(adminUsers(admin), eq(usersTable.role, role)),
      );
    const students = await count(Role.Student);
    const studentIds = (await this.schoolStudents(admin)).map((s) => s.id);
    const today = dayAgo(0);
    const presentToday = await this.db.$count(
      attendance,
      and(
        eq(attendance.date, today),
        inArray(attendance.student_id, studentIds),
        eq(attendance.status, 'present'),
      ),
    );
    const classIds = (
      await this.db
        .select({ id: classesTable.id })
        .from(classesTable)
        .where(adminClasses(admin))
        .orderBy(asc(classesTable.id))
    ).map((c) => c.id);
    const signups = await this.db.query.users.findMany({
      where: adminUsers(admin),
      orderBy: [myDesc(usersTable.created_at), asc(usersTable.id)],
      limit: 6,
    });
    const attempts = await this.db.query.quiz_attempts.findMany({
      where: and(
        inArray(quiz_attempts.student_id, studentIds),
        eq(quiz_attempts.status, 'submitted'),
      ),
      orderBy: [myDesc(quiz_attempts.submitted_at), asc(quiz_attempts.id)],
      limit: 5,
      with: {
        users: { columns: { name: true } },
        quizzes: { with: { subjects: { columns: { name: true } } } },
      },
    });

    return {
      admin: {
        name: admin.name,
        school: school?.name ?? null,
        school_code: school?.code ?? null,
      },
      stats: {
        students,
        teachers: await count(Role.Teacher),
        parents: await count(Role.Parent),
        classes: classIds.length,
        subjects: await this.db.$count(
          subjectsTable,
          eqOrNull(subjectsTable.school_id, sid),
        ),
        attendance_percent: pct(presentToday, students),
        active_assignments: await this.db.$count(
          assignments,
          and(
            inArray(assignments.class_id, classIds),
            eq(assignments.is_published, true),
          ),
        ),
      },
      recent_signups: signups.map((u) => ({
        id: u.id,
        public_id: u.public_id, // not in legacy
        name: u.name,
        role: u.role,
        role_label: roleLabel(u.role),
        created_at: diffForHumans(u.created_at),
      })),
      recent_attempts: attempts.map((a) => ({
        student: a.users?.name ?? null,
        quiz: a.quizzes?.title ?? null,
        subject: a.quizzes?.subjects?.name ?? null,
        score: a.score,
        total: a.total_marks,
        percent: pct(a.score, a.total_marks),
        submitted_at: diffForHumans(a.submitted_at),
      })),
    };
  }

  async paginatedUsers(
    admin: users,
    role: string | null,
    q: string | null,
    perPage: number,
    page: number,
    branchId: bigint | null = null,
    // not in legacy (2026-11-29): status, sign-in activity and sort.
    filters: {
      status?: string | null;
      activity?: string | null;
      sort?: string | null;
      /** A class id, or 'none' (in no class). */
      classId?: string | null;
      /** 'none': no parent (students) / no child (parents) linked. */
      link?: string | null;
      /** not in legacy (2026-11-29): enrolled in a class of this academic year. */
      academicYear?: string | null;
    } = {},
  ) {
    const day = 86_400_000;
    const activity = {
      active_7d: gte(usersTable.last_login_at, new Date(Date.now() - 7 * day)),
      inactive_30d: lt(
        usersTable.last_login_at,
        new Date(Date.now() - 30 * day),
      ),
      never: isNull(usersTable.last_login_at),
    }[filters.activity ?? ''];
    const where = and(
      adminUsers(admin),
      role ? eq(usersTable.role, role) : undefined,
      branchId ? eq(usersTable.branch_id, branchId) : undefined,
      // 'inactive' = any account that can't sign in now (inactive, blocked, on hold).
      filters.status === 'active'
        ? eq(usersTable.status, 'active')
        : filters.status === 'inactive'
          ? ne(usersTable.status, 'active')
          : undefined,
      activity,
      // Raw table names: in relational queries Drizzle re-targets interpolated columns to the outer table.
      filters.classId === 'none'
        ? sql`not exists (select 1 from class_student cs where cs.student_id = ${outer('users', 'id')})`
        : filters.classId
          ? sql`exists (select 1 from class_student cs where cs.student_id = ${outer('users', 'id')} and cs.class_id = ${BigInt(filters.classId)})`
          : undefined,
      // not in legacy (2026-12-05): a student in no class yet (just added or invited) shows under every
      // year, so the admin can find them to resend an invite or enrol them.
      filters.academicYear
        ? sql`(exists (select 1 from class_student cs join classes c on c.id = cs.class_id where cs.student_id = ${outer('users', 'id')} and c.academic_year = ${filters.academicYear}) or (${outer('users', 'role')} = 'student' and not exists (select 1 from class_student cs where cs.student_id = ${outer('users', 'id')})))`
        : undefined,
      filters.link === 'none'
        ? sql`not exists (select 1 from parent_student ps where ps.student_id = ${outer('users', 'id')} or ps.parent_id = ${outer('users', 'id')})`
        : undefined,
      q
        ? or(
            containsCi(usersTable.name, q),
            containsCi(usersTable.email, q),
            containsCi(usersTable.phone, q),
          )
        : undefined,
    );
    const [items, total] = await Promise.all([
      this.db.query.users.findMany({
        where,
        orderBy:
          filters.sort === 'newest'
            ? [desc(usersTable.created_at), desc(usersTable.id)]
            : filters.sort === 'last_active'
              ? [myDesc(usersTable.last_login_at), asc(usersTable.id)]
              : [asc(usersTable.name), asc(usersTable.id)],
        offset: (page - 1) * perPage,
        limit: perPage,
        with: { branches: { columns: BRANCH_REF } },
      }),
      this.db.$count(usersTable, where),
    ]);
    return { items, total };
  }

  /** Web\\AdminController::seatInfo: seats used vs the caps the super admin set (null without a school). */
  async seatInfo(admin: users) {
    const school = admin.school_id
      ? await this.db.query.schools.findFirst({
          where: eq(schools.id, admin.school_id),
        })
      : null;
    if (!school) return null;
    const used = (role: Role.Teacher | Role.Student) =>
      seatsUsed(this.db, school.id, role);
    return {
      teachers_used: await used(Role.Teacher),
      teachers_max: Number(school.max_teachers),
      students_used: await used(Role.Student),
      students_max: Number(school.max_students),
    };
  }

  /**
   * Web\\AdminController::enforceSeatCap (not in the legacy API, which had no cap;
   * the web route did): a 422 on `role` once the school's cap is reached.
   */
  async enforceSeatCap(admin: users, role: string) {
    const seats = await this.seatInfo(admin);
    if (!seats) return;
    if (
      role === (Role.Teacher as string) &&
      seats.teachers_used >= seats.teachers_max
    ) {
      throw ValidationFailed.field(
        'role',
        `Teacher limit reached (${seats.teachers_max}). Contact the platform admin to raise it.`,
      );
    }
    if (
      role === (Role.Student as string) &&
      seats.students_used >= seats.students_max
    ) {
      throw ValidationFailed.field(
        'role',
        `Student limit reached (${seats.students_max}). Contact the platform admin to raise it.`,
      );
    }
  }

  /**
   * not in legacy: the branch a new or edited user belongs to. A branch manager's
   * users are always in its branch; an admin picks one (optional, required for a
   * branch manager). It must belong to the actor's institution (Bodhira Direct has none).
   */
  private async resolveBranch(
    admin: users,
    role: string,
    data: Record<string, unknown>,
  ): Promise<bigint | null> {
    if (isBranchManager(admin)) return admin.branch_id;
    const id =
      data.branch_id == null ? null : BigInt(data.branch_id as string | number);
    if (id === null) {
      if (role === (Role.BranchManager as string))
        throw ValidationFailed.field(
          'branch_id',
          'A branch manager needs a branch.',
        );
      return null;
    }
    await this.assertBranch(admin.school_id, id);
    return id;
  }

  /** 422 on `branch_id` unless the branch belongs to the school. */
  async assertBranch(schoolId: bigint | null, id: bigint) {
    const b = schoolId
      ? await this.db.query.branches.findFirst({
          where: and(
            eq(branchesTable.id, id),
            eq(branchesTable.school_id, schoolId),
          ),
          columns: { id: true },
        })
      : null;
    if (!b)
      throw ValidationFailed.field(
        'branch_id',
        'The selected branch does not belong to your institution.',
      );
  }

  /** AdminService::createUser (username: typed → normalised; students → generated). */
  async createUser(admin: users, data: Record<string, unknown>) {
    const s = (k: string) => (typeof data[k] === 'string' ? data[k] : null);
    const role = s('role')!;
    if (role === (Role.BranchManager as string) && !s('email'))
      throw ValidationFailed.field('email', 'The email field is required.');
    const branchId = await this.resolveBranch(admin, role, data);
    const invite =
      [Role.Student, Role.Teacher, Role.Parent].includes(role as Role) &&
      data.invite === true;
    const explicit = (s('username') ?? '').trim();
    const username = explicit
      ? explicit.replace(/[^a-z0-9\-_.]/gi, '').toLowerCase()
      : role === (Role.Student as string)
        ? await this.roster.generateUsername(admin, s('name')!, s('grade'))
        : null;
    const now = new Date();
    const direct = await directSchoolId(this.db);
    // not in legacy: a student the Super Admin, Sales or Accounts add joins Bodhira Direct.
    const schoolId =
      admin.school_id ??
      (isDirectStaff(admin) && role === (Role.Student as string)
        ? direct
        : null);
    const [row] = await this.db
      .insert(usersTable)
      .values({
        school_id: schoolId,
        branch_id: branchId,
        syllabus_id:
          data.syllabus_id == null
            ? null
            : BigInt(data.syllabus_id as string | number),
        name: s('name')!,
        email: s('email'),
        phone: s('phone'),
        role,
        gender: s('gender'),
        grade: role === (Role.Student as string) ? s('grade') : null,
        dob: dateValue(data.dob),
        // not in legacy (2026-12-05): an invited student has no usable password until they accept.
        status: invite ? 'invited' : 'active',
        username,
        ...(invite
          ? { password: await hashPassword(randomBytes(32).toString('hex')) }
          : s('password') && {
              password: await hashPassword(s('password')!),
              // not in legacy (2026-12-19): it is emailed to them, so it only works until the first sign-in.
              must_change_password: true,
            }),
        // not in legacy (2026-12-05): a student an admin adds finishes onboarding on first sign-in.
        ...(role === (Role.Student as string) && { onboarded_at: null }),
        created_at: now,
        updated_at: now,
      })
      .returning();
    // not in legacy (2026-12-06): an account made with a password emails its owner the sign-in details.
    if (!invite && s('password'))
      void this.notices?.accountCreated(row, s('password'));
    // not in legacy: fixes a gap, an admin-added Direct student got no subscription
    // (so the paywall locked them out). Same trial as self sign-up.
    if (
      row.role === (Role.Student as string) &&
      schoolId &&
      schoolId === direct
    )
      await startTrial(
        this.db,
        row.id,
        await resolveIndividualPlan(this.db, data.plan_key),
        'monthly',
        now,
      );
    return row;
  }

  /** Only the validated keys among name/email/phone/role/gender/grade/dob, plus a new password. */
  async updateUser(admin: users, user: users, data: Record<string, unknown>) {
    await guardSameSchoolUser(this.db, admin, user);
    this.guardManageable(admin, user);
    const fields: Record<string, unknown> = {};
    // Not in legacy: an admin / super admin account keeps its role (the edit
    // form locks the role select; legacy's `in:` rule also refused 'admin').
    const lockRole = !USER_ROLES.includes(user.role as Role);
    for (const k of [
      'name',
      'email',
      'phone',
      'role',
      'gender',
      'grade',
    ] as const) {
      if (k === 'role' && lockRole) continue;
      if (k in data) fields[k] = data[k];
    }
    if ('dob' in data) fields.dob = dateValue(data.dob);
    Object.assign(fields, clearVerification(user, data)); // not in legacy (2026-12-06)
    // not in legacy: the branch (a branch manager can't move users out of its branch).
    if ('branch_id' in data && !isBranchManager(admin))
      fields.branch_id = await this.resolveBranch(admin, user.role, data);
    const newPassword = typeof data.password === 'string' && data.password;
    if (newPassword) fields.password = await hashPassword(newPassword);
    // not in legacy (2026-12-06): a password set by someone else is temporary: changed at next sign-in.
    if (newPassword && user.id !== admin.id) fields.must_change_password = true;
    const [row] = await this.db
      .update(usersTable)
      .set({ ...fields, updated_at: new Date() })
      .where(eq(usersTable.id, user.id))
      .returning();
    // security: not in legacy: a password set by an admin ends the account's sessions
    // (unless the admin changed their own, which keeps the caller's other tokens as is).
    if (newPassword && user.id !== admin.id)
      await this.tokens.revokeAllForUser(user.id);
    return row;
  }

  /**
   * security: not in legacy: an admin manages students, teachers and parents only (and
   * themselves); peer admins and super admins are off limits (school admins are managed
   * by the super admin at /super/schools/:school/admins).
   */
  private guardManageable(admin: users, user: users) {
    const roles = isBranchManager(admin) ? USER_ROLES : EDITABLE_ROLES;
    if (user.id !== admin.id && !roles.includes(user.role as Role))
      throw forbidden();
  }

  async toggleUser(admin: users, user: users) {
    await guardSameSchoolUser(this.db, admin, user);
    this.guardManageable(admin, user);
    // security: not in legacy — approving an on-hold account takes a seat.
    if (user.status === 'on_hold') {
      await assertSeatFree(this.db, user.school_id, user.role, 'status');
    }
    const [row] = await this.db
      .update(usersTable)
      .set({
        // not in legacy (2026-12-05): toggling an invited student deactivates it (it can't be activated without a password).
        status:
          user.status === 'active' || user.status === 'invited'
            ? 'inactive'
            : 'active',
        updated_at: new Date(),
      })
      .where(eq(usersTable.id, user.id))
      .returning();
    // security: not in legacy — a deactivated user is signed out everywhere.
    if (row.status !== 'active') {
      await this.tokens.revokeAllForUser(user.id);
      // security: not in legacy: and their open video sessions.
      await this.tokens.revokeVideoSessions(user.id);
    }
    return row;
  }

  /**
   * not in legacy (2026-12-22): deletes a student or a teacher for good, with their own
   * records (a student's marks, attendance, progress; class places go too). A teacher who
   * set homework or hosts live classes is refused: deleting them would delete those for
   * the students. Their sign-ins, sessions and notifications go too. Parents stay.
   */
  async deleteUser(admin: users, user: users) {
    await guardSameSchoolUser(this.db, admin, user);
    this.guardManageable(admin, user);
    if (user.id === admin.id)
      throw new ApiException(
        "You can't delete your own account.",
        422,
        'user_in_use',
      );
    const role = user.role as Role;
    if (role !== Role.Student && role !== Role.Teacher)
      throw new ApiException(
        'Only students and teachers can be deleted. Switch this account off instead.',
        422,
        'user_in_use',
      );
    if (role === Role.Teacher) {
      const [work, live] = await Promise.all([
        this.db.$count(assignments, eq(assignments.teacher_id, user.id)),
        this.db.$count(live_classes, eq(live_classes.host_id, user.id)),
      ]);
      const kept = [
        work && `${work} homework`,
        live && `${live} live ${live === 1 ? 'class' : 'classes'}`,
      ].filter(Boolean);
      if (kept.length)
        throw new ApiException(
          `${user.name} set ${kept.join(' and ')}, which students would lose. Switch the teacher off instead.`,
          422,
          'user_in_use',
        );
    }
    const MORPH = 'App\\Models\\User';
    try {
      await this.db.transaction(async (tx) => {
        await tx
          .delete(personal_access_tokens)
          .where(
            and(
              eq(personal_access_tokens.tokenable_type, MORPH),
              eq(personal_access_tokens.tokenable_id, user.id),
            ),
          );
        await tx
          .delete(subscriptions)
          .where(
            and(
              eq(subscriptions.subscribable_type, MORPH),
              eq(subscriptions.subscribable_id, user.id),
            ),
          );
        await tx
          .delete(notifications)
          .where(
            and(
              eq(notifications.notifiable_type, MORPH),
              eq(notifications.notifiable_id, user.id),
            ),
          );
        await tx.delete(sessions).where(eq(sessions.user_id, user.id));
        await tx
          .delete(video_sessions)
          .where(eq(video_sessions.user_id, user.id));
        await tx.delete(usersTable).where(eq(usersTable.id, user.id));
      });
    } catch (e) {
      // Something still points at the account: keep it and say so, not a 500.
      if (
        (e as { code?: string })?.code === '23503' ||
        (e as { cause?: { code?: string } })?.cause?.code === '23503'
      )
        throw new ApiException(
          `${user.name} is still linked to other records. Switch the account off instead.`,
          422,
          'user_in_use',
        );
      throw e;
    }
  }

  classes(admin: users) {
    return this.db.query.classes.findMany({
      where: adminClasses(admin),
      orderBy: [
        asc(classesTable.grade),
        asc(classesTable.section),
        asc(classesTable.id),
      ],
      with: {
        users: { columns: { name: true } },
        branches: { columns: BRANCH_REF },
      },
      extras: (t) => ({
        students_count: countOf(class_student, 'class_id', t.id).as(
          'students_count',
        ),
        subjects_count: countOf(class_subject, 'class_id', t.id).as(
          'subjects_count',
        ),
      }),
    });
  }

  /**
   * security: not in legacy — `exists:users,id` accepted any account. The user
   * must be an (optionally role-checked) member of the admin's own school.
   */
  private async assertSchoolUser(
    admin: users,
    id: bigint,
    role: Role,
    field: string,
    message: string,
  ) {
    const u = await this.db.query.users.findFirst({
      where: eq(usersTable.id, id),
      columns: { role: true, school_id: true, branch_id: true },
    });
    // not in legacy: a branch manager picks people of its branch (a teacher with
    // no branch teaches across branches, so it may be assigned too).
    const branchOk =
      !isBranchManager(admin) ||
      u?.branch_id === admin.branch_id ||
      (role === Role.Teacher && u?.branch_id === null);
    if (
      !u ||
      !admin.school_id ||
      u.school_id !== admin.school_id ||
      u.role !== (role as string) ||
      !branchOk
    ) {
      throw ValidationFailed.field(field, message);
    }
  }

  async createClass(admin: users, data: Record<string, unknown>) {
    // not in legacy (2026-12-22): the grade must be one the institution's syllabus has and
    // its branch teaches (only checked when there is a syllabus or a branch choice).
    const grade = String(data.grade).trim();
    {
      const want = isBranchManager(admin)
        ? admin.branch_id
        : data.branch_id != null
          ? BigInt(data.branch_id as string | number)
          : null;
      const { grades, branches } = await this.classGrades(admin);
      const fromSyllabus = grades.filter((g) => g.from_syllabus);
      const has = (list: string[]) =>
        list.some((g) => g.toLowerCase() === grade.toLowerCase());
      if (fromSyllabus.length && !has(fromSyllabus.map((g) => g.grade)))
        throw ValidationFailed.field(
          'grade',
          `Grade ${grade} is not in your institution's syllabus. Ask the Bodhira team to add it.`,
        );
      const branch = want ? branches.find((b) => b.id === want) : undefined;
      if (branch?.grades && !has(branch.grades))
        throw ValidationFailed.field(
          'grade',
          `${branch.name} doesn't teach Grade ${grade}. Add the grade on the branch's page first.`,
        );
    }
    if (data.class_teacher_id != null) {
      await this.assertSchoolUser(
        admin,
        BigInt(data.class_teacher_id as string | number),
        Role.Teacher,
        'class_teacher_id',
        'The selected class teacher must be a teacher of your school.',
      );
    }
    let branchId: bigint | null = null;
    if (isBranchManager(admin)) branchId = admin.branch_id;
    else if (data.branch_id != null) {
      branchId = BigInt(data.branch_id as string | number);
      await this.assertBranch(admin.school_id, branchId);
    }
    const now = new Date();
    const [row] = await insertWithSlug(
      this.db,
      classesTable,
      classesTable.slug,
      `class ${data.grade as string} ${data.section as string}`,
      SLUG_WORD.class,
      (slug) =>
        this.db
          .insert(classesTable)
          .values({
            slug,
            school_id: admin.school_id!,
            branch_id: branchId,
            grade: data.grade as string,
            section: data.section as string,
            class_teacher_id:
              data.class_teacher_id == null
                ? null
                : BigInt(data.class_teacher_id as string | number),
            academic_year:
              (data.academic_year as string | null | undefined) ?? null,
            created_at: now,
            updated_at: now,
          })
          .returning(),
    ).catch((e: unknown) => {
      // security: not in legacy: a duplicate class is a 422 on `section`, not a 500.
      if (uniqueViolation(e) === 'classes_unique')
        throw ValidationFailed.field('section', 'This class already exists.');
      throw e;
    });
    // not in legacy (2026-12-22): the syllabus subjects of this grade come with the new section.
    const linked = await this.linkSyllabusSubjects(admin, row.id, row.grade);
    return Object.assign(row, { subjects_linked: linked });
  }

  /**
   * not in legacy (2026-12-22): the grades classes can be made in. From the syllabuses
   * the institution follows (with how many subjects each brings); none attached = 1–10.
   * Also each branch's own choice of grades (null = all of them).
   */
  async classGrades(admin: users) {
    const schoolId = admin.school_id ?? -1n;
    const rows = await this.db
      .select({
        grade: syllabi.grade,
        syllabus: syllabi.name,
        subjects: sql<number>`(select count(*)::int from ${subjectsTable}
          where ${subjectsTable.syllabus_id} = ${syllabi.id}
            and ${subjectsTable.school_id} is null
            and ${subjectsTable.is_active})`,
      })
      .from(school_syllabus)
      .innerJoin(syllabi, eq(syllabi.id, school_syllabus.syllabus_id))
      .where(
        and(
          eq(school_syllabus.school_id, schoolId),
          eq(syllabi.is_active, true),
        ),
      );
    const byGrade = new Map<
      string,
      {
        grade: string;
        syllabus: string;
        subjects: number;
        from_syllabus: boolean;
      }
    >();
    for (const r of rows) {
      const k = r.grade.toLowerCase();
      const had = byGrade.get(k);
      if (had) had.subjects += r.subjects;
      else byGrade.set(k, { ...r, from_syllabus: true });
    }
    if (!byGrade.size)
      for (let i = 1; i <= 10; i++)
        byGrade.set(String(i), {
          grade: String(i),
          syllabus: '',
          subjects: 0,
          from_syllabus: false,
        });
    const branches = await this.db
      .select({
        id: branchesTable.id,
        name: branchesTable.name,
        grades: branchesTable.grades,
      })
      .from(branchesTable)
      .where(eq(branchesTable.school_id, schoolId))
      .orderBy(asc(branchesTable.name));
    return {
      grades: [...byGrade.values()].sort((x, y) =>
        gradeOrder(x.grade, y.grade),
      ),
      branches,
    };
  }

  /** Links the active syllabus subjects of `grade` (of the school's syllabuses) to a class. */
  private async linkSyllabusSubjects(
    admin: users,
    classId: bigint,
    grade: string,
  ) {
    if (!admin.school_id) return 0;
    const list = await this.db
      .select({ id: subjectsTable.id })
      .from(subjectsTable)
      .innerJoin(syllabi, eq(syllabi.id, subjectsTable.syllabus_id))
      .innerJoin(
        school_syllabus,
        and(
          eq(school_syllabus.syllabus_id, syllabi.id),
          eq(school_syllabus.school_id, admin.school_id),
        ),
      )
      .where(
        and(
          isNull(subjectsTable.school_id),
          eq(subjectsTable.is_active, true),
          eq(syllabi.is_active, true),
          eq(syllabi.grade, grade),
        ),
      );
    if (!list.length) return 0;
    const now = new Date();
    await this.db
      .insert(class_subject)
      .values(
        list.map((x) => ({
          class_id: classId,
          subject_id: x.id,
          created_at: now,
          updated_at: now,
        })),
      )
      .onConflictDoNothing();
    return list.length;
  }

  /**
   * not in legacy (2026-12-22): deletes a class (a section). Its students stay in the
   * institution and only leave the class; its subject links go too. Refused while it
   * has attendance, homework or notes, which would be lost with it.
   */
  async deleteClass(
    admin: users,
    c: { id: bigint; school_id: bigint; branch_id?: bigint | null },
    // not in legacy (2026-12-22): the institution admin may delete it with its records, once warned.
    force = false,
  ) {
    guardSameSchool(admin, c);
    if (force && (admin.role as Role) !== Role.Admin)
      throw new ApiException(
        'Only the institution admin can delete a class with its records.',
        403,
      );
    const [marks, work, notes] = await Promise.all([
      this.db.$count(attendance, eq(attendance.class_id, c.id)),
      this.db.$count(assignments, eq(assignments.class_id, c.id)),
      this.db.$count(study_notes, eq(study_notes.class_id, c.id)),
    ]);
    const kept = [
      marks && 'attendance',
      work && 'homework',
      notes && 'notes',
    ].filter(Boolean);
    if (kept.length && !force)
      throw new ApiException(
        `This class has ${kept.join(' and ')} records, which would be lost. It can't be deleted.`,
        422,
        'class_in_use',
      );
    // Attendance, homework (with its submissions) and notes go with it: ON DELETE CASCADE.
    await this.db.delete(classesTable).where(eq(classesTable.id, c.id));
    return { attendance: marks, homework: work, notes };
  }

  async classDetail(admin: users, classId: bigint) {
    const c = await this.db.query.classes.findFirst({
      where: eq(classesTable.id, classId),
      with: {
        users: { columns: { name: true } },
        branches: { columns: BRANCH_REF },
        class_student: {
          orderBy: (t) => [asc(t.student_id), asc(t.id)],
          with: {
            users: {
              columns: {
                id: true,
                public_id: true,
                name: true,
                grade: true,
                avatar: true,
              },
            },
          },
        },
        class_subject: {
          orderBy: (t) => [asc(t.subject_id), asc(t.id)],
          with: {
            subjects: {
              columns: {
                id: true,
                url_slug: true,
                name: true,
                icon: true,
                grade: true,
              },
            },
          },
        },
      },
    });
    if (!c) throw new Error('No classes found');
    guardSameSchool(admin, c);
    return {
      class: {
        id: c.id,
        slug: c.slug, // not in legacy
        label: classLabel(c),
        grade: c.grade,
        section: c.section,
        academic_year: c.academic_year,
        class_teacher: c.users?.name ?? null,
        class_teacher_id: c.class_teacher_id, // not in legacy (2026-11-29): the edit form
        branch_id: c.branch_id, // not in legacy
        branch: c.branches, // not in legacy
      },
      students: c.class_student.map((r) => ({
        id: r.users.id,
        public_id: r.users.public_id, // not in legacy
        name: r.users.name,
        roll_no: r.roll_no,
        // not in legacy API: the Blade class page shows grade and avatar
        grade: r.users.grade,
        avatar: signedFileUrl(r.users.avatar), // security: not in legacy: signed private-file link
      })),
      subjects: c.class_subject.map((r) => ({
        id: r.subjects.id,
        url_slug: r.subjects.url_slug, // not in legacy
        name: r.subjects.name,
        teacher_id: r.teacher_id,
        // not in legacy API: icon and grade, as the Blade class page shows
        icon: r.subjects.icon,
        grade: r.subjects.grade,
      })),
    };
  }

  /** syncWithoutDetaching: attach, or update the pivot of an existing link. */
  async enrol(
    admin: users,
    classSchool: {
      id: bigint;
      school_id: bigint;
      branch_id?: bigint | null;
    },
    studentId: bigint,
    rollNo: string | null,
  ) {
    guardSameSchool(admin, classSchool);
    await this.assertSchoolUser(
      admin,
      studentId,
      Role.Student,
      'student_id',
      'The selected student must be a student of your school.',
    );
    const now = new Date();
    await this.db
      .insert(class_student)
      .values({
        class_id: classSchool.id,
        student_id: studentId,
        roll_no: rollNo,
        created_at: now,
        updated_at: now,
      })
      .onConflictDoUpdate({
        target: [class_student.class_id, class_student.student_id],
        set: { roll_no: rollNo, updated_at: now },
      });
    // not in legacy (2026-12-22): the student's grade follows the class, so the class's
    // subjects open for them (a wrong grade on the profile, e.g. the section "A", locked them).
    const cls = await this.db.query.classes.findFirst({
      where: eq(classesTable.id, classSchool.id),
      columns: { grade: true },
    });
    if (cls)
      await this.db
        .update(usersTable)
        .set({ grade: cls.grade, updated_at: now })
        .where(
          and(
            eq(usersTable.id, studentId),
            or(isNull(usersTable.grade), ne(usersTable.grade, cls.grade)),
          ),
        );
  }

  async unenrol(
    admin: users,
    classSchool: {
      id: bigint;
      school_id: bigint;
      branch_id?: bigint | null;
    },
    studentId: bigint,
  ) {
    guardSameSchool(admin, classSchool);
    await this.db
      .delete(class_student)
      .where(
        and(
          eq(class_student.class_id, classSchool.id),
          eq(class_student.student_id, studentId),
        ),
      );
  }

  /**
   * not in legacy (2026-11-29): change a class's teacher or academic year. Grade and
   * section stay fixed (they make the class's name and URL).
   */
  async updateClass(
    admin: users,
    c: { id: bigint; school_id: bigint; branch_id?: bigint | null },
    data: Record<string, unknown>,
  ) {
    guardSameSchool(admin, c);
    const set: Partial<typeof classesTable.$inferInsert> = {
      updated_at: new Date(),
    };
    if ('class_teacher_id' in data) {
      const id =
        data.class_teacher_id == null
          ? null
          : BigInt(data.class_teacher_id as string | number);
      if (id !== null)
        await this.assertSchoolUser(
          admin,
          id,
          Role.Teacher,
          'class_teacher_id',
          'The class teacher must be a teacher of your school.',
        );
      set.class_teacher_id = id;
    }
    if ('academic_year' in data)
      set.academic_year = (data.academic_year as string | null) ?? null;
    await this.db
      .update(classesTable)
      .set(set)
      .where(eq(classesTable.id, c.id));
  }

  async linkSubject(
    admin: users,
    classSchool: {
      id: bigint;
      school_id: bigint;
      branch_id?: bigint | null;
    },
    subjectId: bigint,
    teacherId: bigint | null,
  ) {
    guardSameSchool(admin, classSchool);
    // security: not in legacy — the subject must be the school's own, or a
    // syllabus subject (no school) of a syllabus the school opted into.
    const subject = await this.db.query.subjects.findFirst({
      where: eq(subjectsTable.id, subjectId),
      columns: { school_id: true, syllabus_id: true },
    });
    let allowed = false;
    if (subject && admin.school_id) {
      if (subject.school_id === admin.school_id) allowed = true;
      else if (subject.school_id === null && subject.syllabus_id !== null) {
        allowed = !!(await this.db.query.school_syllabus.findFirst({
          where: and(
            eq(school_syllabus.school_id, admin.school_id),
            eq(school_syllabus.syllabus_id, subject.syllabus_id),
          ),
          columns: { id: true },
          orderBy: [asc(school_syllabus.id)],
        }));
      }
    }
    if (!allowed) {
      throw ValidationFailed.field(
        'subject_id',
        'The selected subject is not available to your school.',
      );
    }
    if (teacherId !== null) {
      await this.assertSchoolUser(
        admin,
        teacherId,
        Role.Teacher,
        'teacher_id',
        'The selected teacher must be a teacher of your school.',
      );
    }
    const now = new Date();
    await this.db
      .insert(class_subject)
      .values({
        class_id: classSchool.id,
        subject_id: subjectId,
        teacher_id: teacherId,
        created_at: now,
        updated_at: now,
      })
      .onConflictDoUpdate({
        target: [class_subject.class_id, class_subject.subject_id],
        set: { teacher_id: teacherId, updated_at: now },
      });
  }

  async unlinkSubject(
    admin: users,
    classSchool: {
      id: bigint;
      school_id: bigint;
      branch_id?: bigint | null;
    },
    subjectId: bigint,
  ) {
    guardSameSchool(admin, classSchool);
    await this.db
      .delete(class_subject)
      .where(
        and(
          eq(class_subject.class_id, classSchool.id),
          eq(class_subject.subject_id, subjectId),
        ),
      );
  }

  /**
   * The school's own subjects. not in legacy (2026-11-29): with `withCurricula`, also the
   * platform subjects of the syllabuses the school subscribes to (what classes can link).
   */
  subjects(admin: users, withCurricula = false) {
    const own = eqOrNull(subjectsTable.school_id, admin.school_id);
    return this.db.query.subjects.findMany({
      where:
        withCurricula && admin.school_id
          ? or(
              own,
              and(
                isNull(subjectsTable.school_id),
                inArray(
                  subjectsTable.syllabus_id,
                  this.db
                    .select({ id: school_syllabus.syllabus_id })
                    .from(school_syllabus)
                    .where(eq(school_syllabus.school_id, admin.school_id)),
                ),
              ),
            )
          : own,
      with: {
        syllabi: {
          columns: { id: true, name: true, board: true, grade: true },
        },
      },
      orderBy: [
        myAsc(subjectsTable.grade),
        asc(subjectsTable.sort_order),
        asc(subjectsTable.name),
        asc(subjectsTable.id),
      ],
      extras: (t) => ({
        chapters_count: countOf(chapters, 'subject_id', t.id).as(
          'chapters_count',
        ),
      }),
    });
  }

  async analytics(admin: users) {
    const classes = await this.db.query.classes.findMany({
      where: adminClasses(admin),
      orderBy: [asc(classesTable.id)],
      with: {
        class_student: {
          columns: { student_id: true },
          orderBy: (t) => [asc(t.id)],
        },
      },
    });
    // The school's students as a subquery, so their ids never travel to the API.
    const studentIds = this.schoolStudents(admin);
    const classIds = classes.map((c) => c.id);

    // Per class in two grouped queries (this was two queries per class, the first
    // loading every attendance row the class ever had).
    const attByClass = new Map<bigint, { total: number; present: number }>();
    const avgByClass = new Map<bigint, number>();
    if (classIds.length) {
      const att = await this.db
        .select({
          class_id: attendance.class_id,
          total: sql<number>`count(*)::int`,
          present: sql<number>`(count(*) filter (where ${attendance.status} = 'present'))::int`,
        })
        .from(attendance)
        .where(inArray(attendance.class_id, classIds))
        .groupBy(attendance.class_id);
      att.forEach((a) => attByClass.set(a.class_id, a));
      // avgPct() in SQL: the same float8 operations summed in attempt-id order, so
      // the rounded result matches the per-row JS version exactly.
      const avgs = await this.db
        .select({
          class_id: class_student.class_id,
          sum: sql<number>`sum(case when ${quiz_attempts.total_marks} > 0 then (${quiz_attempts.score}::float8 / ${quiz_attempts.total_marks}) * 100 else 0 end order by ${quiz_attempts.id})`,
          n: sql<number>`count(*)::int`,
        })
        .from(quiz_attempts)
        .innerJoin(
          class_student,
          eq(class_student.student_id, quiz_attempts.student_id),
        )
        .where(
          and(
            inArray(class_student.class_id, classIds),
            eq(quiz_attempts.status, 'submitted'),
          ),
        )
        .groupBy(class_student.class_id);
      avgs.forEach((a) =>
        avgByClass.set(a.class_id, Math.round(Number(a.sum) / a.n)),
      );
    }
    const rows = classes.map((c) => {
      const a = attByClass.get(c.id);
      return {
        id: c.id,
        slug: c.slug, // not in legacy
        label: classLabel(c),
        students: c.class_student.length,
        attendance_percent: pct(a?.present ?? 0, a?.total ?? 0),
        avg_quiz_percent: avgByClass.get(c.id) ?? 0,
      };
    });

    // The last 7 days in one grouped query (was two counts per day).
    const days = Array.from({ length: 7 }, (_, k) => dayAgo(6 - k));
    const byDay = new Map(
      (
        await this.db
          .select({
            date: attendance.date,
            total: sql<number>`count(*)::int`,
            present: sql<number>`(count(*) filter (where ${attendance.status} = 'present'))::int`,
          })
          .from(attendance)
          .where(
            and(
              gte(attendance.date, days[0]),
              lt(attendance.date, dayAgo(-1)),
              inArray(attendance.student_id, studentIds),
            ),
          )
          .groupBy(attendance.date)
      ).map((d) => [dateString(new Date(d.date)), d]),
    );
    const trend = days.map((date) => {
      const d = byDay.get(dateString(date));
      return {
        date: monthDay(date),
        percent: pct(d?.present ?? 0, d?.total ?? 0),
      };
    });

    const classAvg = rows.length
      ? rows.reduce((n, r) => n + r.avg_quiz_percent, 0) / rows.length
      : 0;
    return {
      classes: rows,
      attendance_trend: trend,
      totals: {
        lessons_completed: await this.db.$count(
          lesson_progress,
          and(
            inArray(lesson_progress.student_id, studentIds),
            eq(lesson_progress.status, 'completed'),
          ),
        ),
        quiz_attempts: await this.db.$count(
          quiz_attempts,
          and(
            inArray(quiz_attempts.student_id, studentIds),
            eq(quiz_attempts.status, 'submitted'),
          ),
        ),
        avg_quiz_percent: classAvg ? Math.round(classAvg) : 0,
      },
      // not in legacy (2026-11-29): activity, engagement, subjects, assignments, AI tutor, standings.
      insights: await analyticsInsights(
        this.db,
        studentIds,
        adminClasses(admin),
      ),
    };
  }
}
