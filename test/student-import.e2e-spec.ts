process.env.TZ = 'UTC';

import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { and, eq, inArray, or } from 'drizzle-orm';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { verifyPassword } from '../src/auth/password';
import { TokenService } from '../src/auth/token.service';
import { currentAcademicYear } from '../src/admin/student-import.service';
import { loadEnv } from '../src/config/env';
import { DB, type Db } from '../src/db/db';
import {
  audit_logs,
  branches,
  class_student,
  classes,
  parent_student,
  personal_access_tokens,
  schools,
  users,
} from '../src/db/schema';

loadEnv();

/**
 * not in legacy (2026-11-29): bulk student import. Its own school, branches, class and users,
 * all deleted afterwards (with everything the import created in that school).
 */
describe('Student import (e2e)', () => {
  let app: NestExpressApplication;
  let db: Db;
  const tag = Math.random().toString(36).slice(2, 8);
  const t: Record<string, string> = {};
  let schoolId: bigint;
  let north: bigint;
  const year = currentAcademicYear();
  const http = () => request(app.getHttpServer());
  const post = (who: string, path: string, body: object) =>
    http()
      .post(`/api/v1/admin/imports/students${path}`)
      .set({ Authorization: `Bearer ${t[who]}` })
      .send(body);
  const email = (k: string) => `imp-${tag}-${k}@bodhira.test`;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = configureApp(
      moduleRef.createNestApplication<NestExpressApplication>(),
    );
    await app.init();
    db = app.get<Db>(DB);
    const tokens = app.get(TokenService);
    const now = new Date();
    const [s] = await db
      .insert(schools)
      .values({
        name: `Import ${tag}`,
        slug: `import-${tag}`,
        code: `IM${tag.toUpperCase()}`,
        max_students: 5,
        max_branches: 3,
        created_at: now,
        updated_at: now,
      })
      .returning();
    schoolId = s.id;
    const [b1] = await db
      .insert(branches)
      .values({
        school_id: schoolId,
        name: `North ${tag}`,
        code: `N${tag}`,
        created_at: now,
        updated_at: now,
      })
      .returning();
    const [b2] = await db
      .insert(branches)
      .values({
        school_id: schoolId,
        name: `South ${tag}`,
        created_at: now,
        updated_at: now,
      })
      .returning();
    north = b1.id;
    await db.insert(classes).values({
      slug: `imp-${tag}-9a`,
      school_id: schoolId,
      grade: '9',
      section: 'A',
      academic_year: year,
      branch_id: b2.id,
      created_at: now,
      updated_at: now,
    });
    for (const [who, role, branch] of [
      ['admin', 'admin', null],
      ['manager', 'branch_manager', north],
      ['existingParent', 'parent', null],
    ] as const) {
      const [u] = await db
        .insert(users)
        .values({
          name: `Imp ${who}`,
          email: email(who),
          password: 'x',
          role,
          status: 'active',
          school_id: schoolId,
          branch_id: branch,
          created_at: now,
          updated_at: now,
        })
        .returning();
      t[who] = await tokens.issue(u, 'e2e', [`role:${role}`]);
    }
  });

  afterAll(async () => {
    if (db) {
      const mine = (
        await db
          .select({ id: users.id })
          .from(users)
          .where(eq(users.school_id, schoolId))
      ).map((u) => u.id);
      if (mine.length) {
        await db
          .delete(personal_access_tokens)
          .where(inArray(personal_access_tokens.tokenable_id, mine));
        await db.delete(audit_logs).where(inArray(audit_logs.user_id, mine));
        await db
          .delete(parent_student)
          .where(
            or(
              inArray(parent_student.parent_id, mine),
              inArray(parent_student.student_id, mine),
            ),
          );
      }
      const cls = (
        await db
          .select({ id: classes.id })
          .from(classes)
          .where(eq(classes.school_id, schoolId))
      ).map((c) => c.id);
      if (cls.length)
        await db
          .delete(class_student)
          .where(inArray(class_student.class_id, cls));
      await db.delete(classes).where(eq(classes.school_id, schoolId));
      await db.delete(users).where(eq(users.school_id, schoolId));
      await db.delete(branches).where(eq(branches.school_id, schoolId));
      await db.delete(schools).where(eq(schools.id, schoolId));
    }
    await app?.close();
  });

  it('checks every row without writing anything', async () => {
    const rows = [
      {
        name: 'Asha',
        grade: '9',
        section: 'A',
        roll_no: '1',
        parent_name: 'Ravi',
        parent_phone: '9000000001',
        parent_relation: 'Father',
      },
      {
        name: 'Arun',
        grade: '9',
        section: 'A',
        roll_no: '1',
        parent_name: 'Ravi',
        parent_phone: '9000000001',
      },
      { name: '', grade: '9' },
      { name: 'Dup', grade: '9', email: email('admin') },
      {
        name: 'Bad',
        grade: '9',
        phone: '12345',
        dob: '31/02/2012',
        gender: 'x',
        parent_relation: 'cousin',
      },
      { name: 'Nope', grade: '9', section: 'Z' },
      {
        name: 'Wrong branch',
        grade: '9',
        section: 'A',
        branch: `North ${tag}`,
      },
    ];
    const { body } = await post('admin', '/check', { rows }).expect(200);
    const r = body.data.rows as {
      row: number;
      ok: boolean;
      errors: Record<string, string>;
      warnings: string[];
    }[];
    expect(r[0]).toMatchObject({ row: 2, ok: true });
    expect(r[1].errors.roll_no).toMatch(/row 2/);
    expect(r[2].errors.name).toMatch(/required/);
    expect(r[3].errors.email).toMatch(/already/);
    expect(Object.keys(r[4].errors).sort()).toEqual(
      [
        'dob',
        'gender',
        'parent_name',
        'parent_phone',
        'parent_relation',
        'phone',
      ].sort(),
    );
    expect(r[5].errors.section).toMatch(/doesn't exist/);
    expect(r[6].errors.branch).toMatch(/another branch/);
    expect(body.data.summary).toMatchObject({ total: 7, valid: 1 });
    expect(
      await db.$count(
        users,
        and(eq(users.school_id, schoolId), eq(users.role, 'student')),
      ),
    ).toBe(0);
    // With "create missing classes" the unknown section is a warning instead.
    const again = (
      await post('admin', '/check', {
        rows: [rows[5]],
        create_classes: true,
      }).expect(200)
    ).body.data.rows[0];
    expect(again.ok).toBe(true);
    expect(again.warnings.join(' ')).toMatch(/will be created/);
  });

  it('imports students with classes, parents (shared and existing) and one-time passwords', async () => {
    const rows = [
      {
        name: 'Asha',
        grade: '9',
        section: 'a',
        roll_no: '1',
        dob: '31/05/2012',
        gender: 'Female',
        parent_name: 'Ravi',
        parent_phone: '9000000001',
        parent_relation: 'Father',
      },
      {
        name: 'Arun',
        grade: '9',
        section: 'A',
        roll_no: '2',
        parent_name: 'Ravi',
        parent_phone: '9000000001',
        parent_relation: 'father',
      },
      {
        name: 'Bina',
        grade: '10',
        section: 'B',
        branch: `N${tag}`,
        password: 'Strong#123',
        parent_name: 'Old',
        parent_email: email('existingParent'),
      },
      { name: 'Nobody', grade: '9', email: 'not-an-email' },
    ];
    const { body } = await post('admin', '', {
      rows,
      create_classes: true,
      invite: false, // not in legacy (2026-12-05): invite is the default; this covers generated passwords
    }).expect(200);
    const res = body.data.results as {
      row: number;
      ok: boolean;
      student?: {
        id: number;
        username: string;
        password: string | null;
        class: string | null;
      };
      parent?: { password: string | null; created: boolean };
    }[];
    expect(body.data.summary).toMatchObject({ imported: 3, failed: 1 });
    expect(res[3]).toMatchObject({ row: 5, ok: false });
    // Generated passwords work; a given one isn't echoed.
    const asha = (await db.query.users.findFirst({
      where: eq(users.id, BigInt(res[0].student!.id)),
    }))!;
    expect(await verifyPassword(res[0].student!.password!, asha.password)).toBe(
      true,
    );
    expect(res[2].student!.password).toBeNull();
    expect(asha).toMatchObject({
      dob: expect.anything(),
      gender: 'female',
      grade: '9',
    });
    // Enrolled in the existing 9-A (and its branch), roll numbers kept; 10-B was created in North.
    const enrol = await db
      .select({
        roll: class_student.roll_no,
        section: classes.section,
        branch: classes.branch_id,
      })
      .from(class_student)
      .innerJoin(classes, eq(classes.id, class_student.class_id))
      .where(
        inArray(
          class_student.student_id,
          res.slice(0, 3).map((x) => BigInt(x.student!.id)),
        ),
      );
    expect(enrol.map((e) => `${e.section}:${e.roll ?? ''}`).sort()).toEqual([
      'A:1',
      'A:2',
      'B:',
    ]);
    expect(enrol.find((e) => e.section === 'B')!.branch).toBe(north);
    // Siblings share one new parent; Bina is linked to the existing parent.
    expect(res[0].parent).toMatchObject({ created: true });
    expect(res[0].parent!.password).toBeTruthy();
    expect(res[1].parent!.password).toBeNull();
    const ravi = await db.query.users.findMany({
      where: and(eq(users.phone, '9000000001'), eq(users.school_id, schoolId)),
    });
    expect(ravi).toHaveLength(1);
    expect(
      await db.$count(parent_student, eq(parent_student.parent_id, ravi[0].id)),
    ).toBe(2);
    const existing = (await db.query.users.findFirst({
      where: eq(users.email, email('existingParent')),
    }))!;
    expect(
      await db.$count(
        parent_student,
        and(
          eq(parent_student.parent_id, existing.id),
          eq(parent_student.student_id, BigInt(res[2].student!.id)),
        ),
      ),
    ).toBe(1);
  });

  it('stops at the seat limit and keeps a branch manager in its branch', async () => {
    // 3 students exist, the cap is 5.
    const rows = ['P', 'Q', 'R'].map((n) => ({
      name: n,
      grade: '9',
      branch: 'Anything',
    }));
    const { body } = await post('manager', '/check', { rows }).expect(200);
    const r = body.data.rows as {
      ok: boolean;
      errors: Record<string, string>;
      warnings: string[];
    }[];
    expect(r.map((x) => x.ok)).toEqual([true, true, false]);
    expect(r[2].errors.name).toMatch(/limit/);
    expect(r[0].warnings.join(' ')).toMatch(/ignored/);
    const run = (
      await post('manager', '', {
        rows: rows.slice(0, 1),
        invite: false,
      }).expect(200)
    ).body.data.results[0];
    const made = (await db.query.users.findFirst({
      where: eq(users.id, BigInt(run.student.id)),
    }))!;
    expect(made.branch_id).toBe(north);
  });

  // security: a branch manager links only parents of its own branch (like /admin/users/:user/links).
  it("doesn't let a branch manager link a parent outside its branch", async () => {
    const { body } = await post('manager', '/check', {
      rows: [
        {
          name: 'Z',
          grade: '9',
          parent_name: 'Someone',
          parent_email: email('existingParent'),
        },
      ],
    }).expect(200);
    const r = body.data.rows[0] as {
      ok: boolean;
      errors: Record<string, string>;
      warnings: string[];
    };
    expect(r.ok).toBe(false);
    expect(r.errors.parent_email).toMatch(/not a parent of your/);
    expect(r.warnings.join(' ')).not.toMatch(/Imp existingParent/);
  });

  it('refuses bad requests and other roles', async () => {
    await post('admin', '/check', { rows: [] }).expect(422);
    await post('admin', '/check', {
      rows: Array.from({ length: 501 }, () => ({ name: 'x', grade: '1' })),
    }).expect(422);
    await post('existingParent', '/check', {
      rows: [{ name: 'x', grade: '1' }],
    }).expect(403);
  });
});
