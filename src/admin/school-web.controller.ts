import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
} from '@nestjs/common';
import {
  and,
  eq,
  inArray,
  isNull,
  notInArray,
  sql,
  type SQL,
} from 'drizzle-orm';
import { directSchoolId, individualSchool } from '../common/direct-school';
import { CurrentUser, Roles } from '../common/decorators/auth.decorators';
import { ApiException } from '../common/http/api.exception';
import { ok } from '../common/http/api-response';
import { toModel, withPivot } from '../common/http/eloquent';
import {
  forbidden,
  modelNotFound,
  modelNotFoundClass,
  routeId,
} from '../common/http/laravel';
import { laravelValidate } from '../common/http/laravel-validator';
import { Role, RoleGroups } from '../common/roles';
import { DB, type Db } from '../db/db';
import { asc } from '../db/helpers';
import {
  parent_student,
  school_syllabus,
  schools,
  subjects as subjectsTable,
  syllabi as syllabiTable,
  users as usersTable,
} from '../db/schema';
import type { users } from '../db/types';
import { eqOrNull, isBranchManager, isDirectStaff } from './admin.service';

const USER_MODEL = 'App\\Models\\User';

/**
 * New endpoints for features the legacy school admin had only as web routes:
 * parent ↔ student links (Web\AdminController::linkChild/unlinkChild, the
 * userEdit page) and syllabus opt-in (Web\SchoolSyllabusController).
 */
// not in legacy: the parent links are also open to a branch manager (its branch) and to
// the Super Admin, Sales and Accounts (Bodhira Direct students and their parents only).
@Controller('admin')
@Roles(...RoleGroups.institutionStaff, ...RoleGroups.direct)
export class SchoolWebController {
  constructor(@Inject(DB) private readonly db: Db) {}

  /**
   * Who `admin` may link: its school's (a branch manager: its branch's); for the
   * Super Admin, Sales and Accounts, students and parents with no
   * school or in Direct.
   */
  private scope(admin: users): SQL {
    if (isDirectStaff(admin)) return individualSchool(usersTable.school_id);
    return and(
      eqOrNull(usersTable.school_id, admin.school_id),
      isBranchManager(admin)
        ? eq(usersTable.branch_id, admin.branch_id ?? -1n)
        : undefined,
    )!;
  }

  /** Route-model binding plus AdminController::guard (bare 403 for another school). */
  private async user(admin: users, raw: string) {
    const id = routeId(raw, 'User');
    const u = await this.db.query.users.findFirst({
      where: eq(usersTable.id, id),
    });
    if (!u) throw modelNotFound('User', id);
    if (isDirectStaff(admin)) {
      const direct = await directSchoolId(this.db);
      const inDirect = u.school_id === direct;
      if (!(
        // not in legacy: a student with no school is individual too (direct-school.ts).
        ((u.role as Role) === Role.Student ||
          (u.role as Role) === Role.Parent) &&
        (u.school_id === null || inDirect)
      ))
        throw forbidden();
    } else {
      if (
        u.school_id !== admin.school_id ||
        (isBranchManager(admin) && u.branch_id !== admin.branch_id)
      )
        throw forbidden();
    }
    return u;
  }

  /** The userEdit page: current links (with pivot) and who can still be linked. */
  @Get('users/:user/links')
  async links(@CurrentUser() admin: users, @Param('user') raw: string) {
    const user = await this.user(admin, raw);
    const isParent = (user.role as Role) === Role.Parent;
    if (!isParent && (user.role as Role) !== Role.Student) {
      return ok({ links: [], linkable: [] });
    }
    const pivots = await this.db.query.parent_student.findMany({
      where: isParent
        ? eq(parent_student.parent_id, user.id)
        : eq(parent_student.student_id, user.id),
      orderBy: [asc(parent_student.id)],
    });
    const otherIds = pivots.map((p) => (isParent ? p.student_id : p.parent_id));
    const others = await this.db.query.users.findMany({
      where: inArray(usersTable.id, otherIds),
      orderBy: [asc(usersTable.id)],
    });
    const byId = new Map(others.map((o) => [o.id, o]));
    const links = pivots.flatMap((p) => {
      const o = byId.get(isParent ? p.student_id : p.parent_id);
      return o
        ? [
            withPivot('users', o, p, {
              foreign: isParent ? 'parent_id' : 'student_id',
              related: isParent ? 'student_id' : 'parent_id',
              columns: ['relation'],
            }),
          ]
        : [];
    });
    const linkable = await this.db
      .select(
        isParent
          ? {
              id: usersTable.id,
              public_id: usersTable.public_id,
              name: usersTable.name,
              grade: usersTable.grade,
            }
          : {
              id: usersTable.id,
              public_id: usersTable.public_id,
              name: usersTable.name,
              phone: usersTable.phone,
            },
      )
      .from(usersTable)
      .where(
        and(
          this.scope(admin),
          eq(usersTable.role, isParent ? Role.Student : Role.Parent),
          notInArray(usersTable.id, otherIds),
        ),
      )
      .orderBy(asc(usersTable.name), asc(usersTable.id));
    return ok({ links, linkable });
  }

  /** linkChild: the user is the parent (pick a student) or the student (pick a parent). */
  @Post('users/:user/links')
  @HttpCode(200)
  async link(
    @CurrentUser() admin: users,
    @Param('user') raw: string,
    @Body() body: unknown,
  ) {
    const user = await this.user(admin, raw);
    const data = await laravelValidate(this.db, body, {
      student_id: ['required_without:parent_id', 'nullable', 'exists:users,id'],
      parent_id: ['required_without:student_id', 'nullable', 'exists:users,id'],
      relation: ['nullable', 'string', 'max:20'],
    });
    const key =
      (user.role as Role) === Role.Parent ? 'student_id' : 'parent_id';
    // Legacy reads $data[key] directly; when only the other id was sent it
    // hits an undefined array key, which Laravel turns into a 500.
    if (!(key in data)) {
      throw new ApiException('Server error', 500);
    }
    const otherId = BigInt(Math.trunc(Number(data[key] ?? 0)));
    const [parentId, studentId] =
      key === 'student_id' ? [user.id, otherId] : [otherId, user.id];
    await this.linkParentChild(
      admin,
      parentId,
      studentId,
      (data.relation as string | null | undefined) ?? null,
    );
    return ok(null, 'Link added.');
  }

  /** AdminService::linkParentChild: both must be in the admin's school, with the right roles. */
  private async linkParentChild(
    admin: users,
    parentId: bigint,
    studentId: bigint,
    relation: string | null,
  ) {
    const find = (id: bigint, role: Role) =>
      this.db.query.users.findFirst({
        where: and(
          eq(usersTable.id, id),
          this.scope(admin),
          eq(usersTable.role, role),
        ),
        orderBy: [asc(usersTable.id)],
      });
    const parent = await find(parentId, Role.Parent);
    if (!parent) throw modelNotFoundClass(USER_MODEL);
    const student = await find(studentId, Role.Student);
    if (!student) throw modelNotFoundClass(USER_MODEL);

    // syncWithoutDetaching([id => ['relation' => …]]): insert, or update the
    // pivot's relation (and updated_at) only when it changed.
    const existing = await this.db.query.parent_student.findFirst({
      where: and(
        eq(parent_student.parent_id, parent.id),
        eq(parent_student.student_id, student.id),
      ),
      orderBy: [asc(parent_student.id)],
    });
    const now = new Date();
    // not in legacy: a parent linked to a Direct student moves into Bodhira Direct.
    if (isDirectStaff(admin) && parent.school_id === null) {
      await this.db
        .update(usersTable)
        .set({ school_id: await directSchoolId(this.db), updated_at: now })
        .where(eq(usersTable.id, parent.id));
    }
    if (!existing) {
      await this.db.insert(parent_student).values({
        parent_id: parent.id,
        student_id: student.id,
        relation,
        created_at: now,
        updated_at: now,
      });
    } else if (existing.relation !== relation) {
      await this.db
        .update(parent_student)
        .set({ relation, updated_at: now })
        .where(eq(parent_student.id, existing.id));
    }
  }

  @Delete('users/:user/links/:other')
  async unlink(
    @CurrentUser() admin: users,
    @Param('user') raw: string,
    @Param('other') otherRaw: string,
  ) {
    const user = await this.user(admin, raw);
    const otherId = routeId(otherRaw, 'User');
    const other = await this.db.query.users.findFirst({
      where: eq(usersTable.id, otherId),
    });
    if (!other) throw modelNotFound('User', otherId);
    const [parentId, studentId] =
      (user.role as Role) === Role.Parent
        ? [user.id, other.id]
        : [other.id, user.id];
    // AdminService::unlinkParentChild: the parent must be in the admin's school (any role).
    const parent = await this.db.query.users.findFirst({
      where: and(eq(usersTable.id, parentId), this.scope(admin)),
      orderBy: [asc(usersTable.id)],
    });
    if (!parent) throw modelNotFoundClass(USER_MODEL);
    await this.db
      .delete(parent_student)
      .where(
        and(
          eq(parent_student.parent_id, parent.id),
          eq(parent_student.student_id, studentId),
        ),
      );
    return ok(null, 'Link removed.');
  }

  /** SchoolSyllabusController::index: active syllabi and the ones the school opted into. */
  @Roles(Role.Admin)
  @Get('syllabi')
  async syllabi(@CurrentUser() admin: users) {
    const school = admin.school_id
      ? await this.db.query.schools.findFirst({
          where: and(
            eq(schools.id, admin.school_id),
            isNull(schools.deleted_at),
          ),
          orderBy: [asc(schools.id)],
        })
      : null;
    if (!school) throw new ApiException('You are not linked to a school.', 403);
    const [opted, syllabi] = await Promise.all([
      this.db
        .select({ syllabus_id: school_syllabus.syllabus_id })
        .from(school_syllabus)
        .where(eq(school_syllabus.school_id, school.id))
        .orderBy(asc(school_syllabus.id)),
      this.db.query.syllabi.findMany({
        where: eq(syllabiTable.is_active, true),
        orderBy: [
          asc(syllabiTable.sort_order),
          asc(syllabiTable.board),
          asc(syllabiTable.grade),
          asc(syllabiTable.id),
        ],
      }),
    ]);
    // Not in legacy API: the per-syllabus count the Blade view computes with
    // `$s->subjects()->whereNull('school_id')->count()` (platform subjects only).
    const counts = await this.db
      .select({
        syllabus_id: subjectsTable.syllabus_id,
        n: sql<number>`count(*)`.mapWith(Number),
      })
      .from(subjectsTable)
      .where(isNull(subjectsTable.school_id))
      .groupBy(subjectsTable.syllabus_id);
    const countOfSyllabus = new Map(
      counts.map((c) => [String(c.syllabus_id), c.n]),
    );
    // not in legacy (2026-11-29): each syllabus's subjects with their content, for the cards.
    const { rows: subjectRows } = await this.db.execute<{
      syllabus_id: string;
      id: string;
      name: string;
      icon: string | null;
      chapters: number;
      lessons: number;
    }>(sql`
      select s.syllabus_id::text, s.id::text, s.name, s.icon,
        (select count(*)::int from chapters ch where ch.subject_id = s.id) as chapters,
        (select count(*)::int from lessons l join chapters ch on ch.id = l.chapter_id where ch.subject_id = s.id and l.is_published) as lessons
      from subjects s where s.school_id is null and s.syllabus_id is not null
      order by s.sort_order, s.name`);
    const subjectsOf = (id: bigint) =>
      subjectRows
        .filter((r) => r.syllabus_id === String(id))
        .map((r) => ({
          id: Number(r.id),
          name: r.name,
          icon: r.icon,
          chapters: r.chapters,
          lessons: r.lessons,
        }));
    return ok({
      school: { id: school.id, slug: school.slug, name: school.name },
      syllabi: syllabi.map((s) => ({
        ...toModel('syllabi', s),
        subjects_count: countOfSyllabus.get(String(s.id)) ?? 0,
        subjects: subjectsOf(s.id), // not in legacy (2026-11-29)
      })),
      opted_ids: opted.map((o) => o.syllabus_id),
    });
  }

  /** SchoolSyllabusController::toggle: subscribe or unsubscribe (any syllabus, active or not). */
  @Roles(Role.Admin)
  @Post('syllabi/:syllabus/toggle')
  @HttpCode(200)
  async toggleSyllabus(
    @CurrentUser() admin: users,
    @Param('syllabus') raw: string,
  ) {
    const id = routeId(raw, 'Syllabus');
    const syllabus = await this.db.query.syllabi.findFirst({
      where: eq(syllabiTable.id, id),
    });
    if (!syllabus) throw modelNotFound('Syllabus', id);
    const school = admin.school_id
      ? await this.db.query.schools.findFirst({
          where: and(
            eq(schools.id, admin.school_id),
            isNull(schools.deleted_at),
          ),
          orderBy: [asc(schools.id)],
        })
      : null;
    if (!school) throw forbidden();

    const where = and(
      eq(school_syllabus.school_id, school.id),
      eq(school_syllabus.syllabus_id, syllabus.id),
    );
    if (await this.db.query.school_syllabus.findFirst({ where })) {
      await this.db.delete(school_syllabus).where(where);
      return ok(
        { subscribed: false },
        `Unsubscribed from ${syllabus.name}. Its subjects are no longer visible to your students.`,
      );
    }
    const now = new Date();
    await this.db.insert(school_syllabus).values({
      school_id: school.id,
      syllabus_id: syllabus.id,
      created_at: now,
      updated_at: now,
    });
    return ok(
      { subscribed: true },
      `Subscribed to ${syllabus.name}. Its subjects now appear in your content library.`,
    );
  }
}
