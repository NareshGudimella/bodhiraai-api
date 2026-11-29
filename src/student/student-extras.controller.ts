import { Controller, Get, Inject, Query, UseGuards } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { userInsights } from '../admin/user-insights';
import { planFeatures } from '../billing/plan-features';
import { CurrentUser, Roles } from '../common/decorators/auth.decorators';
import { ok } from '../common/http/api-response';
import { laravelValidate } from '../common/http/laravel-validator';
import { Role } from '../common/roles';
import { DB, type Db } from '../db/db';
import type { users } from '../db/types';
import { classLabel } from '../teacher/teacher.service';
import { SubscribedGuard } from './subscribed.guard';
import { StudentService } from './student.service';

const DAY = 86_400_000;
const pct = (n: number, total: number) =>
  total > 0 ? Math.round((n / total) * 100) : null;

/**
 * not in legacy (2026-11-29): what a student can see about themselves beyond the legacy
 * pages: their class and teachers, their own attendance, and a learning summary.
 * Only the signed-in student's own data; same subscription gate as the home page.
 */
@Controller('student')
@Roles(Role.Student)
@UseGuards(SubscribedGuard)
export class StudentExtrasController {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly students: StudentService,
  ) {}

  /** The student's classes: class teacher, subjects with their teachers, class size. */
  @Get('class')
  async myClass(@CurrentUser() me: users) {
    return ok(await studentClasses(this.db, me.id));
  }

  /** Own attendance for the last `days` days (default 180): each marked day and a summary. */
  @Get('attendance')
  async attendance(
    @CurrentUser() me: users,
    @Query() query: Record<string, unknown>,
  ) {
    const data = await laravelValidate(this.db, query, {
      days: ['nullable', 'integer', 'min:7', 'max:400'],
    });
    const days = data.days ? Number(data.days) : 180;
    const since = new Date(Date.now() - (days - 1) * DAY)
      .toISOString()
      .slice(0, 10);
    const { rows } = await this.db.execute<{
      date: string;
      status: string;
      remarks: string | null;
      class_grade: string;
      class_section: string;
    }>(sql`
      select to_char(a.date, 'YYYY-MM-DD') as date, a.status, a.remarks, c.grade as class_grade, c.section as class_section
        from attendance a join classes c on c.id = a.class_id
       where a.student_id = ${me.id} and a.date >= ${since}
       order by a.date desc`);
    const count = (s: string) => rows.filter((r) => r.status === s).length;
    const present = count('present') + count('late');
    return ok({
      since,
      summary: {
        marked: rows.length,
        present: count('present'),
        late: count('late'),
        absent: count('absent'),
        excused: count('excused'),
        percent: pct(present, rows.length),
      },
      records: rows.map((r) => ({
        date: r.date,
        status: r.status,
        remarks: r.remarks,
        class: classLabel({ grade: r.class_grade, section: r.class_section }),
      })),
    });
  }

  /**
   * not in legacy (2026-11-29): the planner's "Up next": in each of the student's subjects, the
   * first published lesson they haven't opened yet, in course order (chapter, then lesson).
   */
  @Get('next-lessons')
  async nextLessons(@CurrentUser() me: users) {
    const subjectIds = (await this.students.subjectsForStudent(me)).map(
      (x) => x.id,
    );
    if (!subjectIds.length) return ok([]);
    const { rows } = await this.db.execute<{
      id: string;
      url_slug: string | null;
      title: string;
      type: string;
      duration_sec: number | null;
      subject: string;
      subject_icon: string | null;
      chapter: string;
    }>(sql`
      select distinct on (s.id) l.id::text, l.url_slug, l.title, l.type, l.duration_sec,
             s.name as subject, s.icon as subject_icon, ch.title as chapter
        from lessons l join chapters ch on ch.id = l.chapter_id join subjects s on s.id = ch.subject_id
       where s.id in (${sql.join(
         subjectIds.map((i) => sql`${i}`),
         sql`, `,
       )})
         and l.is_published and ch.is_published
         and not exists (select 1 from lesson_progress lp where lp.lesson_id = l.id and lp.student_id = ${me.id})
       order by s.id, ch.sort_order, ch.id, l.sort_order, l.id`);
    return ok(
      rows.map((r) => ({
        lesson_id: Number(r.id),
        lesson_slug: r.url_slug,
        title: r.title,
        type: r.type,
        duration_sec: r.duration_sec ?? 0,
        subject: r.subject,
        subject_icon: r.subject_icon,
        chapter: r.chapter,
      })),
    );
  }

  /** not in legacy (2026-11-29): what the student's plan includes, so the web can offer upgrades. */
  @Get('features')
  async features(@CurrentUser() me: users) {
    return ok(await planFeatures(this.db, me));
  }

  /** The learning summary an institution admin sees on the student's profile. */
  @Get('insights')
  async insights(@CurrentUser() me: users) {
    const all = await userInsights(this.db, me);
    return ok('student' in all ? all.student : null);
  }
}

/** The student's classes: class teacher, subjects with their teachers, class size (student and parent pages). */
export async function studentClasses(db: Db, studentId: bigint) {
  const { rows } = await db.execute<{
    id: string;
    slug: string | null;
    grade: string;
    section: string;
    academic_year: string | null;
    roll_no: string | null;
    class_teacher: string | null;
    class_teacher_email: string | null;
    students: number;
    subjects:
      { name: string; icon: string | null; teacher: string | null }[] | null;
  }>(sql`
      select c.id::text, c.slug, c.grade, c.section, c.academic_year, cs.roll_no,
        t.name as class_teacher, t.email as class_teacher_email,
        (select count(*)::int from class_student m where m.class_id = c.id) as students,
        (select json_agg(json_build_object('name', s.name, 'icon', s.icon, 'teacher', st.name) order by s.name)
           from class_subject x join subjects s on s.id = x.subject_id left join users st on st.id = x.teacher_id
          where x.class_id = c.id) as subjects
      from class_student cs join classes c on c.id = cs.class_id left join users t on t.id = c.class_teacher_id
      where cs.student_id = ${studentId}
      order by c.academic_year desc nulls last, c.grade, c.section`);
  return rows.map((r) => ({
    id: Number(r.id),
    slug: r.slug,
    label: classLabel(r),
    academic_year: r.academic_year,
    roll_no: r.roll_no,
    class_teacher: r.class_teacher
      ? { name: r.class_teacher, email: r.class_teacher_email }
      : null,
    students: r.students,
    subjects: r.subjects ?? [],
  }));
}
