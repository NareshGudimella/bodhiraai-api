process.env.TZ = 'UTC';

import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { loadEnv } from '../src/config/env';

loadEnv();

/**
 * Phase 3 contract checks (teacher, parent, chat, notifications) against the
 * demo seed: teacher 3 owns class 1, parent 5 is linked to student 4.
 * Read-only apart from login tokens.
 */
describe('Teacher, parent, chat, notifications (e2e)', () => {
  let app: NestExpressApplication;
  const tokens: Record<string, string> = {};
  const get = (who: string, path: string) =>
    request(app.getHttpServer())
      .get(`/api/v1${path}`)
      .set({ Authorization: `Bearer ${tokens[who]}` });

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = configureApp(
      moduleRef.createNestApplication<NestExpressApplication>(),
    );
    await app.init();
    for (const [who, identifier] of [
      ['teacher', 'teacher@bodhira.test'],
      ['parent', 'parent@bodhira.test'],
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
        .set({ Authorization: `Bearer ${tokens[who]}` });
    }
    await app.close();
  });

  it('serialises the class like Eloquent: relations, pivots, hidden fields', async () => {
    const { body } = await get('teacher', '/teacher/classes/1').expect(200);
    const c = body.data.class;
    expect(Object.keys(c).slice(-3)).toEqual([
      'students',
      'subjects',
      'class_teacher',
    ]);
    expect(Object.keys(c.students[0].pivot)).toEqual([
      'class_id',
      'student_id',
      'roll_no',
      'created_at',
      'updated_at',
    ]);
    expect(c.students[0]).not.toHaveProperty('password');
    expect(c.created_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.000000Z$/);
  });

  it("guards classes, assignments and quizzes the teacher doesn't own", async () => {
    expect(
      (await get('teacher', '/teacher/classes/999').expect(404)).body.message,
    ).toBe('No query results for model [App\\Models\\Klass] 999');
    await get('student', '/teacher/home').expect(403);
  });

  // not in legacy (2026-11-29): the teacher panel's overview, students, grading and reports.
  it("gives a teacher their classes' overview, students, insights and grading queue", async () => {
    const overview = (await get('teacher', '/teacher/overview').expect(200))
      .body.data as { id: number; label: string }[];
    expect(overview.map((c) => c.id)).toContain(1);
    expect(Object.keys(overview[0])).toEqual(
      expect.arrayContaining(['attendance_30d_percent', 'pending_grading']),
    );
    const students = (await get('teacher', '/teacher/students').expect(200))
      .body.data as { class: { id: number } }[];
    expect(
      students.every((s) => overview.some((c) => c.id === s.class.id)),
    ).toBe(true);
    const insights = (
      await get('teacher', '/teacher/classes/1/insights').expect(200)
    ).body.data;
    expect(insights.attendance_14d).toHaveLength(14);
    const queue = (
      await get('teacher', '/teacher/submissions?status=pending').expect(200)
    ).body;
    expect(Object.keys(queue.meta)).toEqual(
      expect.arrayContaining(['total', 'pending', 'graded']),
    );
    expect(queue.meta.total).toBe(queue.meta.pending);
    await get('teacher', '/teacher/classes/999/insights').expect(404);
    await get('student', '/teacher/overview').expect(403);
    await get('parent', '/teacher/submissions').expect(403);
  });

  // not in legacy (2026-11-29): quiz endpoints also answer under the UI's "tests" name.
  it('serves the same data under tests/ and quizzes/', async () => {
    for (const [who, base] of [
      ['student', '/student'],
      ['teacher', '/teacher'],
    ]) {
      const old = (await get(who, `${base}/quizzes`).expect(200)).body;
      const now = (await get(who, `${base}/tests`).expect(200)).body;
      expect(now).toEqual(old);
    }
    const [first] = (await get('student', '/student/tests').expect(200)).body
      .data as { id: number }[];
    if (first)
      expect(
        (await get('student', `/student/tests/${first.id}`).expect(200)).body,
      ).toEqual(
        (await get('student', `/student/quizzes/${first.id}`).expect(200)).body,
      );
    await get('parent', '/student/tests').expect(403);
  });

  it('links parents only to their own children', async () => {
    await get('parent', '/parent/children/4').expect(200);
    expect(
      (await get('parent', '/parent/children/14').expect(403)).body.message,
    ).toBe('You are not linked to this student.');
    const att = await get(
      'parent',
      '/parent/children/4/attendance?month=2026-06',
    ).expect(200);
    expect(att.body.data.month_label).toBe('June 2026');
  });

  it('lists chat contacts for both roles and blocks students', async () => {
    await get('teacher', '/chat').expect(200);
    await get('parent', '/chat/contacts').expect(200);
    await get('student', '/chat').expect(403);
  });

  // not in legacy (2026-11-29): a parent sees each child's progress, class and report card.
  it("shows a parent their child's progress, class and report, and no one else's", async () => {
    const kids = (await get('parent', '/parent/children').expect(200)).body
      .data as { id: number }[];
    const kid = kids[0].id;
    const progress = (
      await get('parent', `/parent/children/${kid}/progress`).expect(200)
    ).body.data;
    expect(Object.keys(progress)).toContain('activity_30d');
    const cls = (
      await get('parent', `/parent/children/${kid}/class`).expect(200)
    ).body.data as { label: string; subjects: unknown[] }[];
    expect(Array.isArray(cls)).toBe(true);
    const pdf = await get('parent', `/parent/children/${kid}/report`).expect(
      200,
    );
    expect(pdf.headers['content-type']).toMatch(/application\/pdf/);
    // Student 14 isn't their child (as in the older child pages' test).
    await get('parent', '/parent/children/14/progress').expect(403);
    await get('parent', '/parent/children/14/class').expect(403);
    await get('parent', '/parent/children/14/report').expect(403);
    const me = (await get('student', '/auth/me').expect(200)).body.data as {
      id: number;
    };
    expect(kids.some((k) => k.id === me.id)).toBe(true);
    await get('parent', '/parent/children/999999999/progress').expect(404);
    await get('student', `/parent/children/${kid}/progress`).expect(403);
  });

  it('paginates notifications with unread count', async () => {
    const { body } = await get('student', '/me/notifications').expect(200);
    expect(Object.keys(body.meta)).toEqual([
      'current_page',
      'per_page',
      'total',
      'last_page',
      'unread_count',
    ]);
    const missing = await request(app.getHttpServer())
      .post('/api/v1/me/notifications/nope/read')
      .set({ Authorization: `Bearer ${tokens.student}` })
      .expect(404);
    expect(missing.body.message).toBe(
      'No query results for model [Illuminate\\Notifications\\DatabaseNotification].',
    );
  });
});
