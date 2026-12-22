process.env.TZ = 'UTC';

import { randomBytes } from 'node:crypto';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { eq, inArray, like, or } from 'drizzle-orm';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { TokenService } from '../src/auth/token.service';
import { loadEnv } from '../src/config/env';
import { DB, type Db } from '../src/db/db';
import {
  assignments,
  attendance,
  audit_logs,
  branches,
  class_student,
  classes,
  personal_access_tokens,
  schools,
  users,
} from '../src/db/schema';

loadEnv();

const tag = randomBytes(3).toString('hex');

/**
 * not in legacy (2026-12-22): branch grades, classes from the syllabus, and deleting
 * classes, students and teachers. Creates its own school and users, removes them after.
 */
describe('Delete classes, students and teachers (e2e)', () => {
  let app: NestExpressApplication;
  let db: Db;
  let tokens: TokenService;
  let school: bigint;
  let other: bigint;
  const t: Record<string, string> = {};
  const id: Record<string, bigint> = {};
  const now = new Date();
  const stamps = { created_at: now, updated_at: now };
  const http = () => request(app.getHttpServer());
  const as = (who: string) => ({ Authorization: `Bearer ${t[who]}` });
  const api = (
    m: 'get' | 'post' | 'patch' | 'delete',
    who: string,
    path: string,
    body?: object,
  ) => {
    const r = http()[m](`/api/v1${path}`).set(as(who));
    return body ? r.send(body) : r;
  };

  async function mkUser(who: string, role: string, schoolId: bigint) {
    const [u] = await db
      .insert(users)
      .values({
        name: `DL ${who}`,
        email: `dl-${tag}-${who}@bodhira.test`,
        password: 'x',
        role,
        school_id: schoolId,
        status: 'active',
        ...stamps,
      })
      .returning();
    id[who] = u.id;
    t[who] = await tokens.issue(u, 'e2e', [`role:${role}`]);
  }

  async function mkSchool(name: string) {
    const [s] = await db
      .insert(schools)
      .values({
        name: `DL ${name} ${tag}`,
        slug: `dl-${name}-${tag}`,
        code: `DL${name.slice(0, 2).toUpperCase()}${tag.toUpperCase()}`,
        max_branches: 3,
        ...stamps,
      })
      .returning();
    return s.id;
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = configureApp(
      moduleRef.createNestApplication<NestExpressApplication>(),
    );
    await app.init();
    db = app.get<Db>(DB);
    tokens = app.get(TokenService);
    school = await mkSchool('main');
    other = await mkSchool('other');
    await mkUser('admin', 'admin', school);
    await mkUser('admin2', 'admin', school);
    await mkUser('student', 'student', school);
    await mkUser('teacher', 'teacher', school);
    await mkUser('busyTeacher', 'teacher', school);
    await mkUser('foreignAdmin', 'admin', other);
  });

  afterAll(async () => {
    if (db) {
      const sids = [school, other].filter(Boolean);
      const mine = await db
        .select({ id: users.id })
        .from(users)
        .where(
          or(like(users.email, `dl-${tag}-%`), inArray(users.school_id, sids)),
        );
      const uids = mine.map((r) => r.id);
      if (uids.length) {
        await db.delete(audit_logs).where(inArray(audit_logs.user_id, uids));
        await db
          .delete(personal_access_tokens)
          .where(inArray(personal_access_tokens.tokenable_id, uids));
      }
      await db.delete(classes).where(inArray(classes.school_id, sids));
      if (uids.length) await db.delete(users).where(inArray(users.id, uids));
      await db.delete(branches).where(inArray(branches.school_id, sids));
      await db.delete(schools).where(inArray(schools.id, sids));
    }
    await app?.close();
  });

  it('lists grades 1–10 when the institution has no syllabus', async () => {
    const r = await api('get', 'admin', '/admin/class-grades').expect(200);
    expect(r.body.data.grades.map((g: { grade: string }) => g.grade)).toEqual([
      '1',
      '2',
      '3',
      '4',
      '5',
      '6',
      '7',
      '8',
      '9',
      '10',
    ]);
  });

  it('a branch teaches only the grades chosen for it', async () => {
    const b = await api('post', 'admin', '/admin/branches', {
      name: 'Senior',
      grades: ['10', '6', '7', '8', '9'],
    }).expect(201);
    expect(b.body.data.grades).toEqual(['6', '7', '8', '9', '10']);
    const branch = b.body.data.id as number;
    const wrong = await api('post', 'admin', '/admin/classes', {
      grade: '3',
      section: 'A',
      branch_id: branch,
    }).expect(422);
    expect(wrong.body.errors.grade[0]).toMatch(/doesn't teach Grade 3/);
    await api('post', 'admin', '/admin/classes', {
      grade: '6',
      section: 'A',
      branch_id: branch,
    }).expect(201);
    // An edit without grades (an older client) keeps them; an empty list means all.
    await api('patch', 'admin', `/admin/branches/${branch}`, {
      name: 'Senior',
    }).expect(200);
    const kept = await db.query.branches.findFirst({
      where: eq(branches.id, BigInt(branch)),
    });
    expect(kept?.grades).toEqual(['6', '7', '8', '9', '10']);
    const all = await api('patch', 'admin', `/admin/branches/${branch}`, {
      name: 'Senior',
      grades: [],
    }).expect(200);
    expect(all.body.data.grades).toBeNull();
  });

  it('deletes an empty class, and refuses one with attendance', async () => {
    const empty = await api('post', 'admin', '/admin/classes', {
      grade: '4',
      section: 'B',
    }).expect(201);
    const used = await api('post', 'admin', '/admin/classes', {
      grade: '4',
      section: 'C',
    }).expect(201);
    await db.insert(attendance).values({
      class_id: BigInt(used.body.data.id),
      student_id: id.student,
      date: now,
      ...stamps,
    });
    expect([403, 404]).toContain(
      (
        await api(
          'delete',
          'foreignAdmin',
          `/admin/classes/${empty.body.data.id}`,
        )
      ).status,
    );
    await api('delete', 'admin', `/admin/classes/${empty.body.data.id}`).expect(
      200,
    );
    const refused = await api(
      'delete',
      'admin',
      `/admin/classes/${used.body.data.id}`,
    ).expect(422);
    expect(refused.body.code).toBe('class_in_use');
    // The admin may still delete it with its records, when asked to (?force=1).
    await api(
      'delete',
      'admin',
      `/admin/classes/${used.body.data.id}?force=1`,
    ).expect(200);
    expect(
      await db.$count(
        attendance,
        eq(attendance.class_id, BigInt(used.body.data.id)),
      ),
    ).toBe(0);
  });

  it('deletes a student with their class places; their account goes', async () => {
    const c = await api('post', 'admin', '/admin/classes', {
      grade: '5',
      section: 'A',
    }).expect(201);
    await api('post', 'admin', `/admin/classes/${c.body.data.id}/students`, {
      student_id: Number(id.student),
    }).expect(200);
    expect([403, 404]).toContain(
      (await api('delete', 'foreignAdmin', `/admin/users/${id.student}`))
        .status,
    );
    await api('delete', 'admin', `/admin/users/${id.student}`).expect(200);
    expect(
      await db.query.users.findFirst({ where: eq(users.id, id.student) }),
    ).toBeUndefined();
    expect(
      await db.$count(class_student, eq(class_student.student_id, id.student)),
    ).toBe(0);
  });

  it('refuses a teacher who set homework, deletes one who did not', async () => {
    const c = await api('post', 'admin', '/admin/classes', {
      grade: '5',
      section: 'B',
    }).expect(201);
    await db.insert(assignments).values({
      class_id: BigInt(c.body.data.id),
      teacher_id: id.busyTeacher,
      title: `DL homework ${tag}`,
      ...stamps,
    });
    const busy = await api(
      'delete',
      'admin',
      `/admin/users/${id.busyTeacher}`,
    ).expect(422);
    expect(busy.body.code).toBe('user_in_use');
    expect(busy.body.message).toMatch(/1 homework/);
    await db
      .delete(assignments)
      .where(eq(assignments.teacher_id, id.busyTeacher));
    await api('delete', 'admin', `/admin/users/${id.teacher}`).expect(200);
  });

  it('never deletes an admin or yourself', async () => {
    await api('delete', 'admin', `/admin/users/${id.admin2}`).expect(403);
    await api('delete', 'admin', `/admin/users/${id.admin}`).expect(422);
  });
});
