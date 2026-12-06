process.env.TZ = 'UTC';

import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { loadEnv } from '../src/config/env';
import { and, eq, sql } from 'drizzle-orm';
import { DB, type Db } from '../src/db/db';
import { stubIntegrations } from './integrations';
import { STUB_STORAGE } from './s3-stub';
import { audit_logs, users as usersTable } from '../src/db/schema';

loadEnv();

/**
 * Phase 4 contract checks (school admin, super admin) against the demo seed:
 * admin 2 runs school 1, super 1 has no school. Read-only apart from login
 * tokens; the POST below fails validation before any write.
 */
describe('School admin and super admin (e2e)', () => {
  let app: NestExpressApplication;
  const tokens: Record<string, string> = {};
  const as = (who: string) => ({ Authorization: `Bearer ${tokens[who]}` });
  const get = (who: string, path: string) =>
    request(app.getHttpServer()).get(`/api/v1${path}`).set(as(who));

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = configureApp(
      moduleRef.createNestApplication<NestExpressApplication>(),
    );
    await app.init();
    // Storage counts as healthy once configured (the health check doesn't call the bucket).
    stubIntegrations(app).set('storage', STUB_STORAGE);
    for (const [who, identifier] of [
      ['admin', 'admin@bodhira.test'],
      ['super', 'super@bodhira.test'],
      ['student', 'student@bodhira.test'],
    ]) {
      const res = await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .send({ identifier, password: 'password', device: 'e2e' })
        .expect(200);
      tokens[who] = res.body.data.token;
    }
  });

  afterAll(async () => {
    for (const who of Object.keys(tokens)) {
      await request(app.getHttpServer())
        .post('/api/v1/auth/logout')
        .set(as(who));
    }
    await app.close();
  });

  // not in legacy (2026-11-29): ?grades=all lists every grade the school and syllabuses cover.
  it('lists a student every grade only when asked; other grades stay closed', async () => {
    const own = (await get('student', '/student/subjects').expect(200)).body
      .data as { id: number }[];
    expect(own[0]).not.toHaveProperty('syllabus');
    const all = (
      await get('student', '/student/subjects?grades=all').expect(200)
    ).body.data as { id: number; grade: string | null; own_grade: boolean }[];
    expect(own.every((o) => all.some((a) => a.id === o.id))).toBe(true);
    expect(
      all
        .filter((a) => a.own_grade)
        .map((a) => a.id)
        .sort(),
    ).toEqual(own.map((o) => o.id).sort());
    const other = all.find((a) => !a.own_grade);
    // Listed, but still only openable in the student's own grade (legacy rule kept).
    if (other)
      await get('student', `/student/subjects/${other.id}`).expect(403);
  });

  // not in legacy (2026-11-29): notification filters and per-kind counts.
  it('filters notifications by unread and kind, with counts that add up', async () => {
    const all = (
      await get('student', '/me/notifications?with=categories').expect(200)
    ).body;
    const cats = all.meta.categories as Record<
      string,
      { total: number; unread: number }
    >;
    expect(Object.values(cats).reduce((n, c) => n + c.total, 0)).toBe(
      all.meta.total,
    );
    expect(Object.values(cats).reduce((n, c) => n + c.unread, 0)).toBe(
      all.meta.unread_count,
    );
    const unread = (
      await get('student', '/me/notifications?filter=unread').expect(200)
    ).body;
    expect(
      unread.data.every((n: { read_at: string | null }) => n.read_at === null),
    ).toBe(true);
    expect(unread.meta.total).toBe(all.meta.unread_count);
    for (const c of Object.keys(cats)) {
      const one = (
        await get('student', `/me/notifications?category=${c}`).expect(200)
      ).body;
      expect(one.meta.total).toBe(cats[c].total);
    }
  });

  // not in legacy (2026-11-29): the planner's next lessons.
  it('gives each subject its first unopened lesson', async () => {
    const db = app.get<Db>(DB);
    const me = (await db.query.users.findFirst({
      where: eq(usersTable.email, 'student@bodhira.test'),
    }))!;
    const next = (await get('student', '/student/next-lessons').expect(200))
      .body.data as { lesson_id: number; subject: string }[];
    expect(new Set(next.map((n) => n.subject)).size).toBe(next.length);
    for (const n of next) {
      const { rows } = await db.execute<{ n: number }>(
        sql`select count(*)::int as n from lesson_progress where student_id = ${me.id} and lesson_id = ${n.lesson_id}`,
      );
      expect(rows[0].n).toBe(0);
    }
    await get('admin', '/student/next-lessons').expect(403);
  });

  // not in legacy (2026-11-29): a student's own class, attendance and learning summary.
  it('shows a student only their own class, attendance and summary', async () => {
    const db = app.get<Db>(DB);
    const me = (await db.query.users.findFirst({
      where: eq(usersTable.email, 'student@bodhira.test'),
    }))!;
    const cls = (await get('student', '/student/class').expect(200)).body
      .data as { id: number; subjects: unknown[]; students: number }[];
    const { rows: mine } = await db.execute<{ class_id: number }>(
      sql`select class_id::int from class_student where student_id = ${me.id}`,
    );
    expect(cls.map((c) => c.id).sort()).toEqual(
      mine.map((r) => r.class_id).sort(),
    );
    const att = (
      await get('student', '/student/attendance?days=400').expect(200)
    ).body.data;
    const { rows } = await db.execute<{ n: number }>(
      sql`select count(*)::int as n from attendance where student_id = ${me.id} and date >= ${att.since}`,
    );
    expect(att.summary.marked).toBe(rows[0].n);
    expect(att.records).toHaveLength(rows[0].n);
    await get('student', '/student/attendance?days=3').expect(422);
    const ins = (await get('student', '/student/insights').expect(200)).body
      .data;
    expect(Object.keys(ins)).toContain('activity_30d');
    await get('admin', '/student/class').expect(403);
  });

  it('serves the admin dashboard for the admin school', async () => {
    const { body } = await get('admin', '/admin/home').expect(200);
    expect(body.data.admin.school).toBeTruthy();
    expect(Object.keys(body.data.stats)).toEqual([
      'students',
      'teachers',
      'parents',
      'classes',
      'subjects',
      'attendance_percent',
      'active_assignments',
    ]);
  });

  it('paginates users with Laravel meta and validates the query', async () => {
    const { body } = await get(
      'admin',
      '/admin/users?role=student&per_page=2',
    ).expect(200);
    expect(body.data.length).toBeLessThanOrEqual(2);
    expect(body.data.every((u: { role: string }) => u.role === 'student')).toBe(
      true,
    );
    expect(Object.keys(body.meta)).toEqual([
      'current_page',
      'per_page',
      'total',
      'last_page',
    ]);
    const bad = await get(
      'admin',
      '/admin/users?role=wizard&per_page=500',
    ).expect(422);
    expect(Object.keys(bad.body.errors).sort()).toEqual(['per_page', 'role']);
  });

  // not in legacy (2026-11-29): the profile summary, per role, inside the admin's school only.
  it('serves user insights for students, teachers and parents', async () => {
    const first = async (role: string) =>
      (await get('admin', `/admin/users?role=${role}&per_page=1`).expect(200))
        .body.data[0].id as number;
    const s = (
      await get(
        'admin',
        `/admin/users/${await first('student')}/insights`,
      ).expect(200)
    ).body.data;
    expect(Object.keys(s.student)).toEqual([
      'classes',
      'lessons',
      'quizzes',
      'recent_attempts',
      'recent_lessons',
      'attendance_30d',
      'assignments',
      'ai_tutor',
      'activity_30d',
    ]);
    expect(s.student.activity_30d).toHaveLength(30);
    expect(s).toHaveProperty('last_login_at');
    const t = (
      await get(
        'admin',
        `/admin/users/${await first('teacher')}/insights`,
      ).expect(200)
    ).body.data;
    expect(Object.keys(t.teacher)).toEqual([
      'classes',
      'students',
      'assignments',
      'quizzes_created',
      'live_classes',
      'activity_30d',
      'recent_submissions',
    ]);
    expect(Object.keys(t.teacher.activity_30d[0])).toEqual([
      'date',
      'graded',
      'assignments',
    ]);
    for (const c of t.teacher.classes as { subjects: unknown }[])
      expect(Array.isArray(c.subjects)).toBe(true);
    const p = (
      await get(
        'admin',
        `/admin/users/${await first('parent')}/insights`,
      ).expect(200)
    ).body.data;
    expect(Object.keys(p.parent)).toEqual([
      'children',
      'activity_30d',
      'recent_attempts',
    ]);
    // The super admin has no school: not the admin's to see.
    const superId = (await get('super', '/auth/me').expect(200)).body.data
      .id as number;
    const res = await get('admin', `/admin/users/${superId}/insights`);
    expect([403, 404]).toContain(res.status);
  });

  // not in legacy (2026-11-29): filters, sort and per-role details on the users list.
  // Correlated subqueries once bound to the wrong table; checked against plain SQL.
  it('counts teacher classes and expected hand-ins like plain SQL', async () => {
    const db = app.get<Db>(DB);
    const { body } = await get(
      'admin',
      '/admin/users?role=teacher&per_page=100',
    ).expect(200);
    for (const t of body.data as {
      id: number;
      classes_count: number;
      subjects_count: number;
    }[]) {
      const { rows } = await db.execute<{
        classes: number;
        subjects: number;
      }>(sql`
        select (select count(distinct c.id)::int from classes c
                 where c.class_teacher_id = ${t.id}
                    or exists (select 1 from class_subject cs where cs.class_id = c.id and cs.teacher_id = ${t.id})) as classes,
               (select count(distinct subject_id)::int from class_subject where teacher_id = ${t.id}) as subjects`);
      expect([t.classes_count, t.subjects_count]).toEqual([
        rows[0].classes,
        rows[0].subjects,
      ]);
    }
    const a = (await get('admin', '/admin/analytics').expect(200)).body.data
      .insights.assignments;
    const me = (await db.query.users.findFirst({
      where: eq(usersTable.email, 'admin@bodhira.test'),
    }))!;
    const { rows } = await db.execute<{
      expected: number;
      submitted: number;
    }>(sql`
      select coalesce(sum((select count(*) from class_student cs where cs.class_id = a.class_id)), 0)::int as expected,
             (select count(*)::int from assignment_submissions s join assignments x on x.id = s.assignment_id
               join classes c on c.id = x.class_id where c.school_id = ${me.school_id} and s.submitted_at is not null) as submitted
        from assignments a join classes c on c.id = a.class_id
       where c.school_id = ${me.school_id} and a.is_published`);
    const { expected, submitted } = rows[0];
    expect(a.submission_percent).toBe(
      expected ? Math.round((submitted / expected) * 100) : 0,
    );
  });

  it('edits a class teacher and year, keeping fields not sent', async () => {
    const db = app.get<Db>(DB);
    const c = (await get('admin', '/admin/classes').expect(200)).body
      .data[0] as {
      id: number;
      class_teacher: string | null;
      academic_year: string | null;
    };
    const before = (
      await db.execute<{
        class_teacher_id: string | null;
        academic_year: string | null;
      }>(
        sql`select class_teacher_id::text, academic_year from classes where id = ${c.id}`,
      )
    ).rows[0];
    const patch = (body: object) =>
      request(app.getHttpServer())
        .patch(`/api/v1/admin/classes/${c.id}`)
        .set(as('admin'))
        .send(body);
    try {
      await patch({ academic_year: '2099-00' }).expect(200);
      const mid = (
        await db.execute<{
          class_teacher_id: string | null;
          academic_year: string;
        }>(
          sql`select class_teacher_id::text, academic_year from classes where id = ${c.id}`,
        )
      ).rows[0];
      expect(mid).toEqual({
        class_teacher_id: before.class_teacher_id,
        academic_year: '2099-00',
      });
      const student = (
        await get('admin', '/admin/users?role=student&per_page=1').expect(200)
      ).body.data[0].id;
      await patch({ class_teacher_id: student }).expect(422);
    } finally {
      await db.execute(
        sql`update classes set academic_year = ${before.academic_year}, class_teacher_id = ${before.class_teacher_id}::bigint where id = ${c.id}`,
      );
    }
  });

  // not in legacy (2026-11-29): the Academics pages' numbers.
  it('details classes, one class and subjects for the Academics pages', async () => {
    const db = app.get<Db>(DB);
    const classes = (await get('admin', '/admin/classes').expect(200)).body
      .data as Record<string, unknown>[];
    for (const k of [
      'attendance_30d_percent',
      'marked_today',
      'avg_quiz_percent',
      'open_assignments',
      'pending_grading',
      'subjects_without_teacher',
    ])
      expect(classes[0]).toHaveProperty(k);
    const c = classes[0] as {
      id: number;
      students_count: number;
      subjects_count: number;
    };
    const ins = (
      await get('admin', `/admin/classes/${c.id}/insights`).expect(200)
    ).body.data;
    expect(Object.keys(ins)).toEqual([
      'attendance_14d',
      'attendance_14d_percent',
      'avg_quiz_percent',
      'students',
      'subjects',
      'assignments',
    ]);
    expect(ins.attendance_14d).toHaveLength(14);
    expect(ins.students).toHaveLength(c.students_count);
    expect(ins.subjects).toHaveLength(c.subjects_count);
    // One student's quiz average against plain SQL.
    const s = (
      ins.students as { id: number; avg_quiz_percent: number | null }[]
    )[0];
    const { rows } = await db.execute<{ avg: number | null }>(sql`
      select round(avg(case when total_marks > 0 then score::float8 / total_marks * 100 else 0 end))::int as avg
        from quiz_attempts where student_id = ${s.id} and status = 'submitted'`);
    expect(s.avg_quiz_percent).toBe(rows[0].avg);
    await get('admin', '/admin/classes/999999/insights').expect(404);
    const subjects = (await get('admin', '/admin/subjects').expect(200)).body
      .data as Record<string, unknown>[];
    for (const k of [
      'lessons_count',
      'videos_count',
      'quizzes_count',
      'classes_count',
      'teachers',
      'avg_quiz_percent',
      'quiz_attempts',
    ])
      expect(subjects[0]).toHaveProperty(k);
    // Videos counted like the library's playback rule (lessonPlayback): hls or url, not processing.
    const sid = (subjects[0] as { id: number }).id;
    const vids = (
      await db.execute<{ n: number }>(sql`
      select count(*)::int as n from lessons l join chapters ch on ch.id = l.chapter_id
       where ch.subject_id = ${sid} and l.is_published and l.type = 'video'
         and coalesce(l.video_status, '') <> 'processing' and (l.video_hls_path is not null or l.content_url is not null)`)
    ).rows[0].n;
    expect((subjects[0] as { videos_count: number }).videos_count).toBe(vids);
  });

  // not in legacy (2026-11-29): ?include=curricula adds the subscribed syllabuses' subjects.
  it('lists curriculum subjects with their board only when asked', async () => {
    const db = app.get<Db>(DB);
    const own = (await get('admin', '/admin/subjects').expect(200)).body
      .data as { source: string }[];
    expect(own.every((x) => x.source === 'school')).toBe(true);
    const all = (
      await get('admin', '/admin/subjects?include=curricula').expect(200)
    ).body.data as { id: number; source: string; board: string | null }[];
    const me = (await db.query.users.findFirst({
      where: eq(usersTable.email, 'admin@bodhira.test'),
    }))!;
    const { rows } = await db.execute<{ id: number }>(sql`
      select s.id::int from subjects s join school_syllabus ss on ss.syllabus_id = s.syllabus_id
       where s.school_id is null and ss.school_id = ${me.school_id}`);
    expect(
      all
        .filter((x) => x.source === 'curriculum')
        .map((x) => x.id)
        .sort(),
    ).toEqual(rows.map((r) => r.id).sort());
    expect(all.length).toBe(own.length + rows.length);
    expect(
      all.filter((x) => x.source === 'curriculum').every((x) => x.board),
    ).toBe(true);
  });

  // not in legacy (2026-11-29): students by their classes' academic year.
  it('filters students by academic year', async () => {
    const all = (
      await get('admin', '/admin/users?role=student&per_page=100').expect(200)
    ).body.data as {
      id: number;
      classes: { academic_year: string | null }[];
    }[];
    const year = all
      .flatMap((u) => u.classes.map((c) => c.academic_year))
      .find(Boolean);
    expect(year).toBeTruthy();
    const inYear = (
      await get(
        'admin',
        `/admin/users?role=student&academic_year=${year}&per_page=100`,
      ).expect(200)
    ).body.data as { id: number }[];
    expect(inYear.map((u) => u.id).sort()).toEqual(
      all
        // 2026-12-05: a student in no class yet shows under every year.
        .filter(
          (u) =>
            !u.classes.length ||
            u.classes.some((c) => c.academic_year === year),
        )
        .map((u) => u.id)
        .sort(),
    );
    const none = (
      await get(
        'admin',
        '/admin/users?role=student&academic_year=1999-00',
      ).expect(200)
    ).body.data as { classes: unknown[] }[];
    expect(none.every((u) => !u.classes.length)).toBe(true);
    await get('admin', '/admin/users?academic_year=2026').expect(422);
  });

  it('filters students by class and accounts with nothing linked', async () => {
    const all = (
      await get('admin', '/admin/users?role=student&per_page=100').expect(200)
    ).body.data as {
      id: number;
      classes: { id: number }[];
      parents_count: number;
    }[];
    const none = (
      await get(
        'admin',
        '/admin/users?role=student&class_id=none&per_page=100',
      ).expect(200)
    ).body.data as { id: number }[];
    expect(none.map((u) => u.id).sort()).toEqual(
      all
        .filter((u) => !u.classes.length)
        .map((u) => u.id)
        .sort(),
    );
    const cls = all.find((u) => u.classes.length)?.classes[0].id;
    if (cls) {
      const inClass = (
        await get(
          'admin',
          `/admin/users?role=student&class_id=${cls}&per_page=100`,
        ).expect(200)
      ).body.data as { id: number }[];
      expect(inClass.map((u) => u.id).sort()).toEqual(
        all
          .filter((u) => u.classes.some((c) => c.id === cls))
          .map((u) => u.id)
          .sort(),
      );
    }
    const orphans = (
      await get(
        'admin',
        '/admin/users?role=student&link=none&per_page=100',
      ).expect(200)
    ).body.data as { id: number }[];
    expect(orphans.map((u) => u.id).sort()).toEqual(
      all
        .filter((u) => !u.parents_count)
        .map((u) => u.id)
        .sort(),
    );
    await get('admin', '/admin/users?class_id=abc&link=some').expect(422);
  });

  it('filters, sorts and details the users list', async () => {
    const { body } = await get(
      'admin',
      '/admin/users?role=student&per_page=5&sort=last_active',
    ).expect(200);
    const s = body.data[0];
    expect(s).toHaveProperty('last_login_at');
    expect(s).toHaveProperty('created_at');
    expect(Array.isArray(s.classes)).toBe(true);
    for (const k of ['parents_count', 'lessons_completed', 'quiz_attempts'])
      expect(typeof s[k]).toBe('number');
    const never = await get(
      'admin',
      '/admin/users?role=student&activity=never&per_page=100',
    ).expect(200);
    expect(
      never.body.data.every(
        (u: { last_login_at: string | null }) => u.last_login_at === null,
      ),
    ).toBe(true);
    const inactive = await get(
      'admin',
      '/admin/users?status=inactive&per_page=100',
    ).expect(200);
    expect(
      inactive.body.data.every(
        (u: { status: string }) => u.status !== 'active',
      ),
    ).toBe(true);
    const teachers = await get('admin', '/admin/users?role=teacher').expect(
      200,
    );
    expect(typeof teachers.body.data[0].classes_count).toBe('number');
    const bad = await get(
      'admin',
      '/admin/users?status=x&activity=y&sort=z',
    ).expect(422);
    expect(Object.keys(bad.body.errors).sort()).toEqual([
      'activity',
      'sort',
      'status',
    ]);
  });

  it('404s an unknown class with the route-binding message', async () => {
    const { body } = await get('admin', '/admin/classes/999').expect(404);
    expect(body.message).toBe(
      'No query results for model [App\\Models\\Klass] 999',
    );
  });

  it('lists enrol and link options for a class (web helper)', async () => {
    const { body } = await get('admin', '/admin/classes/1/options').expect(200);
    expect(Object.keys(body.data)).toEqual([
      'available_students',
      'available_subjects',
      'teachers',
    ]);
  });

  // not in legacy (2026-11-01): subjects come from the Super Admin's curricula,
  // so the write routes answer 403 before validation.
  it('refuses subject writes before validating', async () => {
    const { body } = await request(app.getHttpServer())
      .post('/api/v1/admin/subjects')
      .set(as('admin'))
      .send({ name: '   ', grade: '12345678901' })
      .expect(403);
    expect(body).toEqual({
      success: false,
      message: "Subjects come from the Super Admin's curricula.",
    });
  });

  it('keeps each console to its role', async () => {
    await get('student', '/admin/home').expect(403);
    await get('admin', '/super/home').expect(403);
    await get('super', '/admin/home').expect(200);
  });

  it('serves super admin schools, users and revenue', async () => {
    const schools = await get('super', '/super/schools?per_page=2').expect(200);
    expect(schools.body.data.length).toBeLessThanOrEqual(2);
    expect(schools.body.meta.per_page).toBe(2);
    // not in legacy (2026-11-29): the detailed list adds role counts and activity
    expect(schools.body.data[0]).toEqual(
      expect.objectContaining({
        students_count: expect.any(Number),
        teachers_count: expect.any(Number),
        parents_count: expect.any(Number),
        admins_count: expect.any(Number),
        branches_count: expect.any(Number),
        syllabi_count: expect.any(Number),
        created_at: expect.any(String),
      }),
    );
    expect(schools.body.data[0]).toHaveProperty('last_active_at');
    expect(schools.body.data[0]).toHaveProperty('created_by_name');
    await get('super', '/super/schools?plan=gold').expect(422);
    await get('super', '/super/schools/999').expect(404);
    const users = await get('super', '/super/users?school_id=999').expect(422);
    expect(users.body.errors.school_id).toEqual([
      'The selected school id is invalid.',
    ]);
    // not in legacy (2026-11-29): per-row detail for the role pages
    const students = await get(
      'super',
      '/super/users?role=student&per_page=3',
    ).expect(200);
    expect(students.body.data[0]).toEqual(
      expect.objectContaining({
        parents_count: expect.any(Number),
        lessons_completed: expect.any(Number),
        quiz_attempts: expect.any(Number),
        children_count: 0,
        classes_led: 0,
      }),
    );
    expect(students.body.data[0].teaching).toBeNull();
    expect(students.body.data[0].family).toBeNull();
    const parents = await get(
      'super',
      '/super/users?role=parent&per_page=3',
    ).expect(200);
    if (parents.body.data.length)
      expect(parents.body.data[0].family).toEqual(
        expect.objectContaining({
          children: expect.any(Array),
          conversations: expect.any(Number),
          messages_sent: expect.any(Number),
        }),
      );
    const teachers = await get(
      'super',
      '/super/users?role=teacher&per_page=3',
    ).expect(200);
    expect(teachers.body.data[0].teaching).toEqual(
      expect.objectContaining({
        classes: expect.any(Number),
        students: expect.any(Number),
        assignments: expect.any(Number),
        to_grade: expect.any(Number),
        quizzes: expect.any(Number),
        live_upcoming: expect.any(Number),
      }),
    );
    for (const k of [
      'last_login_at',
      'classes',
      'quiz_avg',
      'subscription',
      'branch',
      'grade',
      'school_slug',
    ])
      expect(students.body.data[0]).toHaveProperty(k);
    const revenue = await get('super', '/super/revenue').expect(200);
    expect(revenue.body.data.arr).toBe(revenue.body.data.mrr * 12);
    // not in legacy (2026-11-29): lapsed plans, individual plans, 12 months collected
    const r = revenue.body.data;
    expect(Array.isArray(r.lapsed)).toBe(true);
    expect(r.lapsed_mrr).toBe(
      r.lapsed.reduce((n: number, s: { mrr: number }) => n + s.mrr, 0),
    );
    expect(typeof r.individual_mrr).toBe('number');
    expect(r.collected_12m).toHaveLength(12);
    expect(r.collected_12m[11]).toEqual(
      expect.objectContaining({
        institutions: expect.any(Number),
        individuals: expect.any(Number),
      }),
    );
  });

  it('reports health for this runtime', async () => {
    const { body } = await get('super', '/super/health').expect(200);
    expect(body.data.overall).toBe('healthy');
    expect(body.data.node_version).toBe(process.version);
    // legacy's Cache and Queue checks, plus (not in legacy) the rate-limit store and mail
    expect(body.data.checks.map((c: { name: string }) => c.name)).toEqual([
      'PostgreSQL Database',
      'Cache',
      'Queue',
      'Rate-limit store',
      'Mail',
      'Storage',
    ]);
    // not in legacy: runtime, database and integration blocks, without secrets
    expect(body.data.runtime.uptime_s).toBeGreaterThanOrEqual(0);
    expect(body.data.database.migrations_applied).toBeGreaterThan(0);
    expect(body.data.database.tables.length).toBeGreaterThan(0);
    expect(
      body.data.integrations.map((i: { provider: string }) => i.provider),
    ).toEqual(['storage', 'sms', 'whatsapp', 'firebase', 'payments', 'ai']);
    expect(JSON.stringify(body.data)).not.toMatch(/secret|password|api_key/i);
  });

  // not in legacy (2026-11-29): "Login as". Its audit row is removed afterwards (this suite stays read-only).
  it('lets a super admin sign in as another account, never as a super admin', async () => {
    const db = app.get<Db>(DB);
    const [student] = await db
      .select({ id: usersTable.id })
      .from(usersTable)
      .where(eq(usersTable.email, 'student@bodhira.test'));
    const [superAdmin] = await db
      .select({ id: usersTable.id })
      .from(usersTable)
      .where(eq(usersTable.email, 'super@bodhira.test'));
    const post = (who: string, path: string) =>
      request(app.getHttpServer()).post(`/api/v1${path}`).set(as(who));
    try {
      const { body } = await post(
        'super',
        `/super/users/${student.id}/impersonate`,
      ).expect(200);
      expect(body.data.user.role).toBe('student');
      const me = await request(app.getHttpServer())
        .get('/api/v1/auth/me')
        .set({ Authorization: `Bearer ${body.data.token}` })
        .expect(200);
      expect(me.body.data.id).toBe(Number(student.id));
      // Return to my account: logout revokes the impersonation token.
      await request(app.getHttpServer())
        .post('/api/v1/auth/logout')
        .set({ Authorization: `Bearer ${body.data.token}` })
        .expect(200);
      await request(app.getHttpServer())
        .get('/api/v1/auth/me')
        .set({ Authorization: `Bearer ${body.data.token}` })
        .expect(401);
      // Never yourself or another super admin; never for other roles.
      await post('super', `/super/users/${superAdmin.id}/impersonate`).expect(
        422,
      );
      await post('admin', `/super/users/${student.id}/impersonate`).expect(403);
      const feed = await get('super', '/super/admin-activity').expect(200);
      expect(feed.body.data[0].action).toBe('user.impersonate');
    } finally {
      await db
        .delete(audit_logs)
        .where(
          and(
            eq(audit_logs.action, 'user.impersonate'),
            eq(audit_logs.subject_id, student.id),
          ),
        );
    }
  });
});
