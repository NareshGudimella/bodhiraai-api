import { Controller, Get, Inject, Param, Query } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { classesOverview, classInsights } from '../admin/academics-insights';
import { CurrentUser, Roles } from '../common/decorators/auth.decorators';
import { ok } from '../common/http/api-response';
import { iso8601, routeId } from '../common/http/laravel';
import { Role } from '../common/roles';
import { DB, type Db } from '../db/db';
import { signedFileUrl } from '../storage/file-url';
import type { users } from '../db/types';
import { classLabel, TeacherService } from './teacher.service';

const PER_PAGE = 20;

/**
 * not in legacy (2026-11-29): the teacher panel's Students, Attendance, Grading and Reports
 * pages. Every class here is one the teacher teaches (class teacher or a subject in it).
 */
@Controller('teacher')
@Roles(Role.Teacher)
export class TeacherInsightsController {
  constructor(
    private readonly teachers: TeacherService,
    @Inject(DB) private readonly db: Db,
  ) {}

  /** Each class with its 30-day attendance, today's register, test average and open coursework. */
  @Get('overview')
  async overview(@CurrentUser() user: users) {
    const rows = await this.teachers.classesTaught(user);
    const stats = await classesOverview(
      this.db,
      rows.map((c) => c.id),
    );
    return ok(
      rows.map((c) => ({
        id: c.id,
        slug: c.slug,
        label: classLabel(c),
        grade: c.grade,
        section: c.section,
        academic_year: c.academic_year,
        students_count: c.students_count,
        is_class_teacher: c.class_teacher_id === user.id,
        ...stats.get(c.id),
      })),
    );
  }

  @Get('classes/:class/insights')
  async classInsights(@CurrentUser() user: users, @Param('class') raw: string) {
    const c = await this.teachers.findClass(routeId(raw, 'Klass'));
    await this.teachers.guardClass(user, c);
    return ok(await classInsights(this.db, c.id));
  }

  /** Every student in the teacher's classes, with their standing in that class. */
  @Get('students')
  async students(@CurrentUser() user: users) {
    const rows = await this.teachers.classesTaught(user);
    // shortcut: one insights query set per class; fine for a teacher's handful of classes.
    const perClass = await Promise.all(
      rows.map(async (c) => {
        const { students } = await classInsights(this.db, c.id);
        return students.map((s) => ({
          ...s,
          class: { id: c.id, slug: c.slug, label: classLabel(c) },
        }));
      }),
    );
    return ok(perClass.flat());
  }

  /** The grading queue: hand-ins to the teacher's assignments, newest first. */
  @Get('submissions')
  async submissions(
    @CurrentUser() user: users,
    @Query('status') status?: string,
    @Query('page') rawPage?: string,
  ) {
    const graded = status === 'graded';
    const page = Math.max(1, Math.min(1000, Number(rawPage) || 1));
    const where = sql`x.teacher_id = ${user.id} and s.submitted_at is not null and s.graded_at is ${sql.raw(graded ? 'not null' : 'null')}`;
    const [list, counts] = await Promise.all([
      this.db.execute<{
        id: string;
        status: string;
        score: number | null;
        feedback: string | null;
        note: string | null;
        file_url: string | null;
        submitted_at: Date | null;
        graded_at: Date | null;
        assignment_id: string;
        assignment_slug: string | null;
        title: string;
        due_date: Date | null;
        max_marks: number | null;
        subject: string | null;
        grade: string | null;
        section: string | null;
        student_id: string;
        student_public_id: string | null;
        student: string;
        avatar: string | null;
      }>(sql`
        select s.id::text, s.status, s.score, s.feedback, s.note, s.file_url, s.submitted_at, s.graded_at,
          x.id::text as assignment_id, x.slug as assignment_slug, x.title, x.due_date, x.max_marks,
          sub.name as subject, c.grade, c.section,
          u.id::text as student_id, u.public_id as student_public_id, u.name as student, u.avatar
        from assignment_submissions s
        join assignments x on x.id = s.assignment_id
        join users u on u.id = s.student_id
        left join classes c on c.id = x.class_id
        left join subjects sub on sub.id = x.subject_id
        where ${where}
        order by s.submitted_at ${sql.raw(graded ? 'desc' : 'asc')}, s.id
        limit ${PER_PAGE} offset ${(page - 1) * PER_PAGE}`),
      this.db.execute<{ pending: number; graded: number }>(sql`
        select (count(*) filter (where s.graded_at is null))::int as pending,
               (count(*) filter (where s.graded_at is not null))::int as graded
        from assignment_submissions s join assignments x on x.id = s.assignment_id
        where x.teacher_id = ${user.id} and s.submitted_at is not null`),
    ]);
    const { pending = 0, graded: gradedCount = 0 } = counts.rows[0] ?? {};
    const total = graded ? gradedCount : pending;
    const at = (d: Date | null) => iso8601(d ? new Date(d) : null);
    return ok(
      list.rows.map((r) => ({
        id: Number(r.id),
        status: r.status,
        score: r.score,
        feedback: r.feedback,
        note: r.note,
        file_url: signedFileUrl(r.file_url),
        submitted_at: at(r.submitted_at),
        graded_at: at(r.graded_at),
        late: !!(
          r.due_date &&
          r.submitted_at &&
          new Date(r.submitted_at) > new Date(r.due_date)
        ),
        assignment: {
          id: Number(r.assignment_id),
          slug: r.assignment_slug,
          title: r.title,
          subject: r.subject,
          due_date: at(r.due_date),
          max_marks: r.max_marks,
          class: r.grade
            ? classLabel({ grade: r.grade, section: r.section ?? '' })
            : null,
        },
        student: {
          id: Number(r.student_id),
          public_id: r.student_public_id,
          name: r.student,
          avatar: signedFileUrl(r.avatar),
        },
      })),
      null,
      {
        current_page: page,
        per_page: PER_PAGE,
        total,
        last_page: Math.max(1, Math.ceil(total / PER_PAGE)),
        pending,
        graded: gradedCount,
      },
    );
  }
}
