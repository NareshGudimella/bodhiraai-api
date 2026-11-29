process.env.TZ = 'UTC';

import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { loadEnv } from '../src/config/env';
import { and, eq } from 'drizzle-orm';
import { DB, type Db } from '../src/db/db';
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
    ).toEqual(['storage', 'sms', 'payments', 'ai']);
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
