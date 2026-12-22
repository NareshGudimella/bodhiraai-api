import { ID_MAX, PHONE_FORMAT, NEW_PASSWORD_RULES } from '../common/http/rules';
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
  Query,
} from '@nestjs/common';
import { and, desc, eq, inArray, isNull, notInArray, or } from 'drizzle-orm';
import { CurrentUser, Roles } from '../common/decorators/auth.decorators';
import { Client, type ClientInfo } from '../common/decorators/client.decorator';
import { AuditService } from '../cms/audit.service';
import { ok } from '../common/http/api-response';
import { ApiException } from '../common/http/api.exception';
import { AdminContentService } from './admin-content.service';
import { iso8601, modelNotFound, routeId } from '../common/http/laravel';
import { userRowDetails } from './user-row-details';
import { userInsights } from './user-insights';
import {
  classInsights,
  classesOverview,
  subjectsOverview,
} from './academics-insights';
import { laravelValidate } from '../common/http/laravel-validator';
import { pageFrom, pageMeta } from '../common/http/paginate';
import { Role, RoleGroups } from '../common/roles';
import { DB, type Db } from '../db/db';
import { asc } from '../db/helpers';
import {
  class_student,
  parent_contact_requests,
  student_invites,
  branches,
  class_subject,
  classes,
  subjects,
  users as usersTable,
} from '../db/schema';
import type { users } from '../db/types';
import { classLabel } from '../teacher/teacher.service';
import {
  AdminService,
  BRANCH_REF,
  EDITABLE_ROLES,
  USER_ROLES,
  adminUsers,
  isBranchManager,
  lockedRoleOf,
  eqOrNull,
  guardSameSchool,
  guardSameSchoolUser,
} from './admin.service';
import { signedFileUrl } from '../storage/file-url';
import { RateLimit } from '../common/decorators/rate-limit';
import { StudentInviteService } from '../auth/student-invite.service';
import { userResource } from '../auth/user.resource';

const ROLES = Object.values(Role).join(',');
const USER_MODEL = 'App\\Models\\User';
/** not in legacy (2026-12-05): roles an admin may invite instead of setting a password. */
const INVITABLE: string[] = [Role.Student, Role.Teacher, Role.Parent];

/** AdminApiController::validateUser (with `->ignore($user->id)` on update). */
const userRules = (
  ignore?: bigint,
  lockedRole?: string,
  creatable: Role[] = USER_ROLES,
  // not in legacy (2026-12-05): an invited student has no password yet.
  invite = false,
) => {
  const u = ignore ? `,${ignore}` : '';
  return {
    name: ['required', 'string', 'max:120'],
    email: ['nullable', 'email', 'max:160', `unique:users,email${u}`],
    phone: [
      'nullable',
      'string',
      'max:20',
      PHONE_FORMAT,
      `unique:users,phone${u}`,
    ],
    username: [
      'nullable',
      'string',
      'max:40',
      'regex:/^[a-zA-Z0-9._\\-]+$/',
      `unique:users,username${u}`,
    ],
    // Not in legacy: an admin account being edited may only keep its own role.
    role: ['required', `in:${lockedRole ?? creatable.join(',')}`],
    // not in legacy: the branch (optional; required for a branch manager, checked in AdminService).
    branch_id: ['nullable', 'integer', 'min:1', `max:${ID_MAX}`],
    gender: ['nullable', 'string', 'max:10'],
    grade: ['nullable', 'string', 'max:10'],
    dob: ['nullable', 'date', 'before:today', 'after:1900-01-01'],
    password: invite
      ? ['nullable']
      : [ignore ? 'nullable' : 'required', 'string', ...NEW_PASSWORD_RULES],
    invite: ['nullable', 'boolean'], // not in legacy (2026-12-05)
  };
};

const SUBJECTS_READ_ONLY = "Subjects come from the Super Admin's curricula.";

/** /api/v1/admin/* — port of Api\V1\Admin\AdminApiController (admins and super admins). */
@Controller('admin')
@Roles(...RoleGroups.institutionStaff, Role.SuperAdmin)
export class AdminController {
  constructor(
    private readonly admin: AdminService,
    private readonly content_: AdminContentService,
    private readonly invites: StudentInviteService,
    @Inject(DB) private readonly db: Db,
    private readonly audit: AuditService,
  ) {}

  /** not in legacy (2026-12-06): each invited user's latest invite (when it was sent, when it expires). */
  private async latestInvites(list: users[]) {
    const ids = list.filter((u) => u.status === 'invited').map((u) => u.id);
    const rows = ids.length
      ? await this.db
          .select()
          .from(student_invites)
          .where(inArray(student_invites.user_id, ids))
          .orderBy(desc(student_invites.id))
      : [];
    const out = new Map<
      bigint,
      {
        sent_email_at: string | null;
        sent_whatsapp_at: string | null;
        expires_at: string | null;
      }
    >();
    for (const r of rows)
      if (!out.has(r.user_id))
        out.set(r.user_id, {
          sent_email_at: iso8601(r.sent_email_at),
          sent_whatsapp_at: iso8601(r.sent_whatsapp_at),
          expires_at: iso8601(r.expires_at),
        });
    return out;
  }

  /** not in legacy (2026-12-05): parent contacts the student added while onboarding (pending). */
  private async contactRequests(u: users) {
    const rows = await this.db.query.parent_contact_requests.findMany({
      where: and(
        eq(parent_contact_requests.student_id, u.id),
        eq(parent_contact_requests.status, 'pending'),
      ),
      orderBy: [asc(parent_contact_requests.id)],
    });
    // not in legacy (2026-12-06): who linked or dismissed it.
    const ids = rows.flatMap((r) => (r.handled_by ? [r.handled_by] : []));
    const by = new Map(
      (ids.length
        ? await this.db.query.users.findMany({
            where: inArray(usersTable.id, ids),
            columns: { id: true, name: true },
          })
        : []
      ).map((h) => [h.id, h]),
    );
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      phone: r.phone,
      email: r.email,
      relation: r.relation,
      created_at: iso8601(r.created_at),
      handled_by: (r.handled_by && by.get(r.handled_by)) ?? null,
    }));
  }

  private async findUser(raw: string) {
    const id = routeId(raw, 'User');
    const u = await this.db.query.users.findFirst({
      where: eq(usersTable.id, id),
    });
    if (!u) throw modelNotFound('User', id);
    return u;
  }

  private async findClass(raw: string) {
    const id = routeId(raw, 'Klass');
    const c = await this.db.query.classes.findFirst({
      where: eq(classes.id, id),
      columns: { id: true, school_id: true, branch_id: true },
    });
    if (!c) throw modelNotFound('Klass', id);
    return c;
  }

  private async findSubject(raw: string) {
    const id = routeId(raw, 'Subject');
    const s = await this.db.query.subjects.findFirst({
      where: eq(subjects.id, id),
      columns: { id: true, school_id: true },
    });
    if (!s) throw modelNotFound('Subject', id);
    return s;
  }

  @Get('home')
  async home(@CurrentUser() user: users) {
    return ok(await this.admin.dashboard(user));
  }

  @Get('users')
  async users(
    @CurrentUser() user: users,
    @Query() query: Record<string, unknown>,
  ) {
    const data = await laravelValidate(this.db, query, {
      role: ['nullable', `in:${ROLES}`],
      q: ['nullable', 'string', 'max:120'],
      per_page: ['nullable', 'integer', 'min:1', 'max:100'],
      branch_id: ['nullable', 'integer', 'min:1', `max:${ID_MAX}`], // not in legacy
      // not in legacy (2026-11-29)
      status: ['nullable', 'in:active,inactive'],
      activity: ['nullable', 'in:active_7d,inactive_30d,never'],
      sort: ['nullable', 'in:name,newest,last_active'],
      // A class id, or 'none' for students in no class.
      class_id: ['nullable', 'regex:/^(none|[1-9][0-9]{0,17})$/'],
      // 'none': students with no parent linked, parents with no child linked.
      link: ['nullable', 'in:none'],
      // Students in a class of that academic year (classes.academic_year, e.g. 2026-27).
      academic_year: ['nullable', 'regex:/^[0-9]{4}-[0-9]{2}$/'],
    });
    const perPage = data.per_page ? Number(data.per_page) : 20;
    const page = pageFrom(query.page);
    const { items, total } = await this.admin.paginatedUsers(
      user,
      (data.role as string | null) ?? null,
      (data.q as string | null) ?? null,
      perPage,
      page,
      data.branch_id ? BigInt(data.branch_id as string) : null,
      {
        status: data.status as string | null,
        activity: data.activity as string | null,
        sort: data.sort as string | null,
        classId: (data.class_id as string | null) ?? null,
        link: (data.link as string | null) ?? null,
        academicYear: (data.academic_year as string | null) ?? null,
      },
    );
    const details = await userRowDetails(this.db, items);
    const invites = await this.latestInvites(items);
    return ok(
      items.map((u) => ({
        id: u.id,
        public_id: u.public_id, // not in legacy
        name: u.name,
        email: u.email,
        phone: u.phone,
        role: u.role,
        grade: u.grade,
        status: u.status,
        branch_id: u.branch_id, // not in legacy
        branch: u.branches ?? null, // not in legacy
        invite: invites.get(u.id) ?? null, // not in legacy (2026-12-06)
        // not in legacy API: the Blade list shows avatars (signed: security: not in legacy)
        avatar: signedFileUrl(u.avatar),
        // not in legacy (2026-11-29): sign-in, join date and the role's details.
        last_login_at: iso8601(u.last_login_at),
        created_at: iso8601(u.created_at),
        ...details.get(u.id),
      })),
      null,
      pageMeta(page, perPage, total),
    );
  }

  @Post('users')
  async createUser(
    @CurrentUser() user: users,
    @Client() client: ClientInfo,
    @Body() body: unknown,
  ) {
    // not in legacy (2026-12-05): a student, teacher or parent is invited (no password) unless invite=false or a password is sent.
    const b = (body ?? {}) as {
      role?: unknown;
      invite?: unknown;
      password?: unknown;
    };
    const flag = [true, 'true', 1, '1'].includes(b.invite as never)
      ? true
      : [false, 'false', 0, '0'].includes(b.invite as never)
        ? false
        : null;
    const invite =
      INVITABLE.includes(b.role as string) && (flag ?? !b.password);
    const data = await laravelValidate(
      this.db,
      body,
      // not in legacy: an institution admin may also create branch managers.
      userRules(
        undefined,
        undefined,
        user.role === (Role.Admin as string) ? EDITABLE_ROLES : USER_ROLES,
        invite,
      ),
    );
    await this.admin.enforceSeatCap(user, data.role as string);
    const created = await this.admin.createUser(user, { ...data, invite });
    const sent = invite ? await this.invites.issue(user, created) : null;
    // not in legacy (2026-12-06): invites are audited.
    if (sent)
      await this.audit.log(
        user,
        client,
        'user.invite_sent',
        { type: USER_MODEL, id: created.id },
        { sent: sent.sent },
      );
    return ok(
      {
        ...userResource(created),
        username: created.username,
        invite: sent,
      },
      'User created.',
    );
  }

  /** not in legacy (2026-12-05): a new invite link for a student, teacher or parent who hasn't accepted yet (the old link stops working). */
  @Post('users/:user/invite')
  @HttpCode(200)
  @RateLimit(30, 'user', 60 * 60_000)
  async resendInvite(
    @CurrentUser() user: users,
    @Client() client: ClientInfo,
    @Param('user') raw: string,
    @Body() body: unknown,
  ) {
    const u = await this.findUser(raw);
    await guardSameSchoolUser(this.db, user, u);
    if (!INVITABLE.includes(u.role) || u.status !== 'invited')
      throw new ApiException(
        'This user is not waiting for an invite.',
        422,
        'not_invited',
      );
    // `notify: false`: just a fresh link to copy and share (no email or WhatsApp).
    const notify = (body as { notify?: unknown } | null)?.notify !== false;
    const out = await this.invites.issue(user, u, notify);
    // not in legacy (2026-12-06)
    await this.audit.log(
      user,
      client,
      'user.invite_resent',
      { type: USER_MODEL, id: u.id },
      { notify, sent: out.sent },
    );
    return ok(out, notify ? 'Invite sent.' : 'New invite link created.');
  }

  /** not in legacy (2026-12-05): the school handled a parent contact a student added while onboarding. */
  @Post('parent-contacts/:id/status')
  @HttpCode(200)
  async parentContactStatus(
    @CurrentUser() user: users,
    @Client() client: ClientInfo,
    @Param('id') raw: string,
    @Body() body: unknown,
  ) {
    const id = routeId(raw, 'ParentContactRequest');
    const req = await this.db.query.parent_contact_requests.findFirst({
      where: eq(parent_contact_requests.id, id),
    });
    if (!req) throw modelNotFound('ParentContactRequest', id);
    await guardSameSchoolUser(
      this.db,
      user,
      await this.findUser(String(req.student_id)),
    );
    const data = await laravelValidate(this.db, body, {
      status: ['required', 'in:linked,dismissed'],
    });
    await this.db
      .update(parent_contact_requests)
      .set({
        status: data.status as string,
        handled_by: user.id,
        updated_at: new Date(),
      })
      .where(eq(parent_contact_requests.id, id));
    // not in legacy (2026-12-06)
    await this.audit.log(
      user,
      client,
      'parent_contact.status_changed',
      { type: 'App\\Models\\ParentContactRequest', id: req.id },
      { status: data.status, previous_status: req.status },
    );
    return ok({ id: req.id, status: data.status }, 'Parent contact updated.');
  }

  /** New (not in the legacy API): seat usage panel of the legacy web create-user page. */
  @Get('users/seats')
  async seats(@CurrentUser() user: users) {
    return ok(await this.admin.seatInfo(user));
  }

  /** New (not in the legacy API): one user for the web edit form (legacy userEdit page). */
  /** not in legacy (2026-11-29): the profile page's summary for one account. */
  @Get('users/:user/insights')
  async userInsights(@CurrentUser() user: users, @Param('user') raw: string) {
    const u = await this.findUser(raw);
    await guardSameSchoolUser(this.db, user, u);
    return ok(await userInsights(this.db, u));
  }

  @Get('users/:user')
  async user(@CurrentUser() user: users, @Param('user') raw: string) {
    const u = await this.findUser(raw);
    await guardSameSchoolUser(this.db, user, u);
    const branch = u.branch_id
      ? ((await this.db.query.branches.findFirst({
          where: eq(branches.id, u.branch_id),
          columns: BRANCH_REF,
        })) ?? null)
      : null;
    return ok({
      id: u.id,
      public_id: u.public_id, // not in legacy
      name: u.name,
      email: u.email,
      phone: u.phone,
      username: u.username,
      role: u.role,
      gender: u.gender,
      grade: u.grade,
      dob: u.dob ? u.dob.toISOString().slice(0, 10) : null,
      status: u.status,
      branch_id: u.branch_id, // not in legacy
      branch, // not in legacy
      invite: (await this.latestInvites([u])).get(u.id) ?? null, // not in legacy (2026-12-06)
      // not in legacy (2026-12-05): parent contacts the student added while onboarding.
      ...(u.role === (Role.Student as string) && {
        parent_contact_requests: await this.contactRequests(u),
      }),
    });
  }

  @Patch('users/:user')
  async updateUser(
    @CurrentUser() user: users,
    @Client() client: ClientInfo,
    @Param('user') raw: string,
    @Body() body: unknown,
  ) {
    const target = await this.findUser(raw);
    const data = await laravelValidate(
      this.db,
      body,
      userRules(target.id, lockedRoleOf(target)),
    );
    const u = await this.admin.updateUser(user, target, data);
    // not in legacy (2026-12-06): a password set for someone else is audited (never the password).
    if (typeof data.password === 'string' && data.password && u.id !== user.id)
      await this.audit.log(
        user,
        client,
        'user.password_set',
        { type: USER_MODEL, id: u.id },
        { via: 'admin.users.update' },
      );
    return ok({ id: u.id, public_id: u.public_id }, 'User updated.');
  }

  @Post('users/:user/toggle')
  @HttpCode(200)
  async toggleUser(@CurrentUser() user: users, @Param('user') raw: string) {
    const u = await this.admin.toggleUser(user, await this.findUser(raw));
    return ok({ status: u.status }, 'User status toggled.');
  }

  /** not in legacy (2026-12-22): delete a student or teacher; 422 `user_in_use` when refused. */
  @Delete('users/:user')
  @Roles(Role.Admin, Role.BranchManager)
  async deleteUser(
    @CurrentUser() user: users,
    @Param('user') raw: string,
    @Client() client: ClientInfo,
  ) {
    const target = await this.findUser(raw);
    await this.admin.deleteUser(user, target);
    await this.audit.log(
      user,
      client,
      'user.deleted',
      { type: USER_MODEL, id: target.id },
      {
        name: target.name,
        role: target.role,
        school_id: Number(target.school_id),
      },
    );
    return ok(null, `${target.name} deleted.`);
  }

  @Get('classes')
  async classes(@CurrentUser() user: users) {
    const rows = await this.admin.classes(user);
    const overview = await classesOverview(
      this.db,
      rows.map((c) => c.id),
    );
    return ok(
      rows.map((c) => ({
        id: c.id,
        slug: c.slug, // not in legacy
        label: classLabel(c),
        grade: c.grade,
        section: c.section,
        academic_year: c.academic_year,
        class_teacher: c.users?.name ?? null,
        branch_id: c.branch_id, // not in legacy
        branch: c.branches ?? null, // not in legacy
        students_count: c.students_count,
        subjects_count: c.subjects_count,
        ...overview.get(c.id), // not in legacy (2026-11-29)
      })),
    );
  }

  @Post('classes')
  async createClass(@CurrentUser() user: users, @Body() body: unknown) {
    const data = await laravelValidate(this.db, body, {
      grade: ['required', 'string', 'max:10'],
      section: ['required', 'string', 'max:10'],
      academic_year: ['nullable', 'string', 'max:9'],
      class_teacher_id: ['nullable', 'exists:users,id'],
      branch_id: ['nullable', 'integer', 'min:1', `max:${ID_MAX}`], // not in legacy
    });
    const c = await this.admin.createClass(user, data);
    return ok(
      {
        id: c.id,
        slug: c.slug,
        branch_id: c.branch_id,
        subjects_linked: c.subjects_linked, // not in legacy (2026-12-22)
      },
      c.subjects_linked
        ? `Class created with ${c.subjects_linked} subjects from the syllabus.`
        : 'Class created.',
    );
  }

  /** not in legacy (2026-12-22): the grades classes can be made in, and each branch's grades. */
  @Get('class-grades')
  async classGrades(@CurrentUser() user: users) {
    return ok(await this.admin.classGrades(user));
  }

  /**
   * not in legacy (2026-12-22): delete a class (section); 422 `class_in_use` with records,
   * unless the institution admin sends ?force=1 (its attendance, homework and notes go too).
   */
  @Delete('classes/:class')
  async deleteClass(
    @CurrentUser() user: users,
    @Param('class') raw: string,
    @Client() client: ClientInfo,
    @Query('force') force?: string,
  ) {
    const c = await this.findClass(raw);
    const lost = await this.admin.deleteClass(
      user,
      c,
      force === '1' || force === 'true',
    );
    await this.audit.log(
      user,
      client,
      'class.deleted',
      { type: 'App\\Models\\Klass', id: c.id },
      { school_id: Number(c.school_id), ...lost },
    );
    return ok(null, 'Class deleted.');
  }

  @Get('classes/:class')
  async classShow(@CurrentUser() user: users, @Param('class') raw: string) {
    const c = await this.findClass(raw);
    return ok(await this.admin.classDetail(user, c.id));
  }

  /**
   * New (not in the legacy API): what can be added to a class, from the legacy
   * web AdminService::classDetail (available_students / available_subjects / teachers).
   */
  /** not in legacy (2026-11-29): change the class teacher or academic year. */
  @Patch('classes/:class')
  async updateClass(
    @CurrentUser() user: users,
    @Param('class') raw: string,
    @Body() body: unknown,
  ) {
    const c = await this.findClass(raw);
    const data = await laravelValidate(this.db, body, {
      class_teacher_id: ['nullable', 'integer', 'min:1', `max:${ID_MAX}`],
      academic_year: ['nullable', 'string', 'max:9'],
    });
    await this.admin.updateClass(user, c, data);
    return ok(null, 'Class updated.');
  }

  /** not in legacy (2026-11-29): the class page's attendance, students, subjects and coursework. */
  @Get('classes/:class/insights')
  async classInsights(@CurrentUser() user: users, @Param('class') raw: string) {
    const c = await this.findClass(raw);
    guardSameSchool(user, c);
    return ok(await classInsights(this.db, c.id));
  }

  @Get('classes/:class/options')
  async classOptions(@CurrentUser() user: users, @Param('class') raw: string) {
    const c = await this.findClass(raw);
    guardSameSchool(user, c);
    const [enrolled, linked] = await Promise.all([
      this.db
        .select({ student_id: class_student.student_id })
        .from(class_student)
        .where(eq(class_student.class_id, c.id))
        .orderBy(asc(class_student.id)),
      this.db
        .select({ subject_id: class_subject.subject_id })
        .from(class_subject)
        .where(eq(class_subject.class_id, c.id))
        .orderBy(asc(class_subject.id)),
    ]);
    const [students, subjectRows, teachers] = await Promise.all([
      this.db
        .select({
          id: usersTable.id,
          public_id: usersTable.public_id,
          name: usersTable.name,
          grade: usersTable.grade,
        })
        .from(usersTable)
        .where(
          and(
            adminUsers(user),
            eq(usersTable.role, Role.Student),
            notInArray(
              usersTable.id,
              enrolled.map((e) => e.student_id),
            ),
          ),
        )
        .orderBy(asc(usersTable.name), asc(usersTable.id)),
      this.db
        .select({
          id: subjects.id,
          url_slug: subjects.url_slug,
          name: subjects.name,
          grade: subjects.grade,
        })
        .from(subjects)
        .where(
          and(
            eqOrNull(subjects.school_id, user.school_id),
            notInArray(
              subjects.id,
              linked.map((l) => l.subject_id),
            ),
          ),
        )
        .orderBy(asc(subjects.name), asc(subjects.id)),
      this.db
        .select({ id: usersTable.id, name: usersTable.name })
        .from(usersTable)
        .where(
          and(
            // not in legacy: a branch manager also assigns the teachers that have no branch.
            isBranchManager(user)
              ? and(
                  eq(usersTable.school_id, user.school_id ?? -1n),
                  eq(usersTable.role, Role.Teacher),
                  or(
                    eq(usersTable.branch_id, user.branch_id ?? -1n),
                    isNull(usersTable.branch_id),
                  ),
                )
              : and(adminUsers(user), eq(usersTable.role, Role.Teacher)),
          ),
        )
        .orderBy(asc(usersTable.name), asc(usersTable.id)),
    ]);
    return ok({
      available_students: students,
      available_subjects: subjectRows,
      teachers,
    });
  }

  @Post('classes/:class/students')
  @HttpCode(200)
  async enrol(
    @CurrentUser() user: users,
    @Param('class') raw: string,
    @Body() body: unknown,
  ) {
    const c = await this.findClass(raw);
    const data = await laravelValidate(this.db, body, {
      student_id: ['required', 'exists:users,id'],
      roll_no: ['nullable', 'string', 'max:20'],
    });
    await this.admin.enrol(
      user,
      c,
      BigInt(data.student_id as string | number),
      (data.roll_no as string | null) ?? null,
    );
    return ok(null, 'Student enrolled.');
  }

  @Delete('classes/:class/students/:student')
  async unenrol(
    @CurrentUser() user: users,
    @Param('class') raw: string,
    @Param('student') studentRaw: string,
  ) {
    const c = await this.findClass(raw);
    const student = await this.findUser(studentRaw);
    await this.admin.unenrol(user, c, student.id);
    return ok(null, 'Student removed.');
  }

  @Post('classes/:class/subjects')
  @HttpCode(200)
  async linkSubject(
    @CurrentUser() user: users,
    @Param('class') raw: string,
    @Body() body: unknown,
  ) {
    const c = await this.findClass(raw);
    const data = await laravelValidate(this.db, body, {
      subject_id: ['required', 'exists:subjects,id'],
      teacher_id: ['nullable', 'exists:users,id'],
    });
    await this.admin.linkSubject(
      user,
      c,
      BigInt(data.subject_id as string | number),
      data.teacher_id == null
        ? null
        : BigInt(data.teacher_id as string | number),
    );
    return ok(null, 'Subject linked.');
  }

  @Delete('classes/:class/subjects/:subject')
  async unlinkSubject(
    @CurrentUser() user: users,
    @Param('class') raw: string,
    @Param('subject') subjectRaw: string,
  ) {
    const c = await this.findClass(raw);
    const s = await this.findSubject(subjectRaw);
    await this.admin.unlinkSubject(user, c, s.id);
    return ok(null, 'Subject unlinked.');
  }

  @Get('subjects')
  async subjects(
    @CurrentUser() user: users,
    @Query('include') include?: string,
  ) {
    // not in legacy (2026-11-29): `?include=curricula` adds the subscribed syllabuses' subjects.
    const rows = await this.admin.subjects(user, include === 'curricula');
    const overview = await subjectsOverview(
      this.db,
      rows.map((s) => s.id),
      this.admin.schoolStudentIds(user),
    );
    return ok(
      rows.map((s) => ({
        id: s.id,
        name: s.name,
        slug: s.slug,
        url_slug: s.url_slug, // not in legacy
        grade: s.grade,
        icon: s.icon,
        color: s.color,
        is_active: s.is_active,
        description: s.description, // not in legacy API: the web edit form needs it
        chapters_count: s.chapters_count,
        ...overview.get(s.id), // not in legacy (2026-11-29)
        // not in legacy (2026-11-29): where it comes from, for the per-board view.
        source: s.school_id === null ? 'curriculum' : 'school',
        board: s.syllabi?.board ?? null,
        syllabus: s.syllabi ? { id: s.syllabi.id, name: s.syllabi.name } : null,
      })),
    );
  }

  /**
   * not in legacy (2026-11-01): subjects come from the Super Admin's curricula,
   * so school admins can no longer create, edit or delete them (403 before any
   * lookup or validation). Existing school subjects stay; the Super Admin
   * manages them in /content.
   */
  @Post('subjects')
  createSubject() {
    throw new ApiException(SUBJECTS_READ_ONLY, 403);
  }

  @Patch('subjects/:subject')
  updateSubject() {
    throw new ApiException(SUBJECTS_READ_ONLY, 403);
  }

  @Delete('subjects/:subject')
  deleteSubject() {
    throw new ApiException(SUBJECTS_READ_ONLY, 403);
  }

  /** not in legacy (2026-11-01): the curricula the school uses, to watch (AdminContentService). */
  @Get('content')
  async content(@CurrentUser() user: users) {
    return ok(await this.content_.content(user));
  }

  @Get('analytics')
  async analytics(@CurrentUser() user: users) {
    return ok(await this.admin.analytics(user));
  }
}
