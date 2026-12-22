process.env.TZ = 'UTC';

import { randomBytes } from 'node:crypto';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { and, eq, inArray, like, or } from 'drizzle-orm';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { hashPassword } from '../src/auth/password';
import { TokenService } from '../src/auth/token.service';
import { loadEnv } from '../src/config/env';
import { DB, type Db } from '../src/db/db';
import {
  audit_logs,
  branches,
  class_student,
  classes,
  parent_student,
  password_reset_tokens,
  personal_access_tokens,
  schools,
  users,
} from '../src/db/schema';
import type { schools as School } from '../src/db/types';

loadEnv();

const tag = randomBytes(3).toString('hex');

/**
 * not in legacy (2026-12-05): only the Super Admin creates and deletes branches;
 * staff reset student, parent and school-admin passwords (POST /users/:user/password-reset).
 */
// Setup boots the app and creates users: more than the 5 s default while the whole suite runs in parallel.
jest.setTimeout(60_000);

describe('Branch creation and staff password resets (e2e)', () => {
  let app: NestExpressApplication;
  let db: Db;
  let tokens: TokenService;
  let school: School;
  let other: School;
  const ids: Record<string, bigint> = {};
  const t: Record<string, string> = {};
  const http = () => request(app.getHttpServer());
  const as = (who: string) => ({ Authorization: `Bearer ${t[who]}` });
  const email = (k: string) => `pr-${tag}-${k}@bodhira.test`;
  const stamps = { created_at: new Date(), updated_at: new Date() };
  const reset = (who: string, target: string, body: object) =>
    http()
      .post(`/api/v1/users/${ids[target]}/password-reset`)
      .set(as(who))
      .send(body);
  // A reset signs the target out, so actors get a new token when a test needs them.
  const fresh = async (who: string) => {
    const u = await db.query.users.findFirst({ where: eq(users.id, ids[who]) });
    t[who] = await tokens.issue(u!, 'e2e', [`role:${u!.role}`]);
  };
  const GOOD = 'Temp#Pass9word';

  async function mk(
    who: string,
    role: string,
    schoolId: bigint | null,
    extra: Partial<typeof users.$inferInsert> = {},
  ) {
    const [u] = await db
      .insert(users)
      .values({
        name: `PR ${who}`,
        email: email(who),
        password: await hashPassword('Old#Pass1word'),
        role,
        school_id: schoolId,
        status: 'active',
        ...stamps,
        ...extra,
      })
      .returning();
    ids[who] = u.id;
    t[who] = await tokens.issue(u, 'e2e', [`role:${role}`]);
    return u;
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
    const mkSchool = async (n: string, max: number) =>
      (
        await db
          .insert(schools)
          .values({
            name: `PR ${n} ${tag}`,
            slug: `pr-${n}-${tag}`,
            code: `PR${n.toUpperCase()}${tag.toUpperCase()}`,
            max_branches: max,
            ...stamps,
          })
          .returning()
      )[0];
    school = await mkSchool('a', 2);
    other = await mkSchool('b', 1);
    const [b1] = await db
      .insert(branches)
      .values({ school_id: school.id, name: `PR B1 ${tag}`, ...stamps })
      .returning();
    const [b2] = await db
      .insert(branches)
      .values({ school_id: school.id, name: `PR B2 ${tag}`, ...stamps })
      .returning();
    await mk('super', 'super_admin', null);
    await mk('sales', 'sales', null);
    await mk('admin', 'admin', school.id);
    await mk('adminB', 'admin', other.id);
    await mk('bm1', 'branch_manager', school.id, { branch_id: b1.id });
    await mk('teacher', 'teacher', school.id);
    await mk('teacher2', 'teacher', school.id);
    await mk('s1', 'student', school.id, { branch_id: b1.id });
    await mk('s2', 'student', school.id, { branch_id: b2.id });
    await mk('sOther', 'student', other.id);
    await mk('sInvited', 'student', school.id, {
      status: 'invited',
      password: null,
    });
    await mk('p1', 'parent', school.id, { branch_id: b1.id });
    await mk('p2', 'parent', school.id, { branch_id: b2.id });
    await mk('pNoEmail', 'parent', school.id, {
      email: null,
      phone: `9${tag.padEnd(9, '1').replace(/[a-f]/g, '1')}`,
    });
    const now = stamps;
    const [cls] = await db
      .insert(classes)
      .values({
        school_id: school.id,
        grade: '9',
        section: tag,
        name: `PR ${tag}`,
        class_teacher_id: ids.teacher,
        ...now,
      } as typeof classes.$inferInsert)
      .returning();
    await db
      .insert(class_student)
      .values({ class_id: cls.id, student_id: ids.s1, ...now });
    await db
      .insert(parent_student)
      .values({ parent_id: ids.p1, student_id: ids.s1, ...now });
    await db
      .insert(parent_student)
      .values({ parent_id: ids.p2, student_id: ids.s2, ...now });
  });

  afterAll(async () => {
    if (db) {
      const mine = await db
        .select({ id: users.id })
        .from(users)
        .where(like(users.email, `pr-${tag}-%`));
      const uids = mine.map((r) => r.id);
      if (uids.length) {
        await db.delete(audit_logs).where(inArray(audit_logs.user_id, uids));
        await db
          .delete(parent_student)
          .where(inArray(parent_student.parent_id, uids));
        await db
          .delete(personal_access_tokens)
          .where(inArray(personal_access_tokens.tokenable_id, uids));
      }
      const sids = [school?.id, other?.id].filter((x) => x !== undefined);
      if (sids.length) {
        await db.delete(classes).where(inArray(classes.school_id, sids));
        await db.delete(users).where(inArray(users.school_id, sids));
        await db.delete(branches).where(inArray(branches.school_id, sids));
      }
      if (uids.length) await db.delete(users).where(inArray(users.id, uids));
      await db
        .delete(password_reset_tokens)
        .where(like(password_reset_tokens.email, `pr-${tag}-%`));
      if (sids.length)
        await db.delete(schools).where(inArray(schools.id, sids));
    }
    await app?.close();
  });

  describe('branches', () => {
    const body = (n: string) => ({ name: `PR new ${n} ${tag}` });
    // not in legacy (2026-12-22): the institution admin creates branches; the Super Admin
    // can't, but still deletes them.
    it('an institution admin cannot delete a branch, and creating keeps to the plan', async () => {
      // School A already holds its 2 of 2.
      const full = await http()
        .post('/api/v1/admin/branches')
        .set(as('admin'))
        .send(body('x'));
      expect(full.status).toBe(422);
      const list = await http().get('/api/v1/admin/branches').set(as('admin'));
      expect(list.status).toBe(200);
      const first = (list.body as { data: { branches: { id: number }[] } }).data
        .branches[0];
      const del = await http()
        .delete(`/api/v1/admin/branches/${first.id}`)
        .set(as('admin'));
      expect(del.status).toBe(403);
      // Still there; renaming is still allowed.
      const patch = await http()
        .patch(`/api/v1/admin/branches/${first.id}`)
        .set(as('admin'))
        .send({ name: `PR B1 renamed ${tag}` });
      expect(patch.status).toBe(200);
    });

    it('a branch manager, sales and the super admin cannot create', async () => {
      expect(
        (
          await http()
            .post('/api/v1/admin/branches')
            .set(as('bm1'))
            .send(body('y'))
        ).status,
      ).toBe(403);
      expect(
        (
          await http()
            .post(`/api/v1/super/schools/${other.id}/branches`)
            .set(as('sales'))
            .send(body('z'))
        ).status,
      ).toBe(403);
      const sup = await http()
        .post(`/api/v1/super/schools/${other.id}/branches`)
        .set(as('super'))
        .send(body('s'));
      expect(sup.status).toBe(403);
      expect((sup.body as { code: string }).code).toBe('institution_only');
    });

    it('the institution admin creates, the plan limit holds, the super admin deletes', async () => {
      const ok = await http()
        .post('/api/v1/admin/branches')
        .set(as('adminB'))
        .send(body('one'));
      expect(ok.status).toBe(201);
      const over = await http()
        .post('/api/v1/admin/branches')
        .set(as('adminB'))
        .send(body('two'));
      expect(over.status).toBe(422);
      const id = (ok.body as { data: { id: number } }).data.id;
      expect(
        (
          await http()
            .delete(`/api/v1/super/schools/${other.id}/branches/${id}`)
            .set(as('sales'))
        ).status,
      ).toBe(403);
      expect(
        (
          await http()
            .delete(`/api/v1/super/schools/${other.id}/branches/${id}`)
            .set(as('super'))
        ).status,
      ).toBe(200);
      // not in legacy (2026-12-06): both are audited.
      const logged = await db
        .select({ action: audit_logs.action, user_id: audit_logs.user_id })
        .from(audit_logs)
        .where(
          and(
            eq(audit_logs.subject_id, BigInt(id)),
            like(audit_logs.action, 'branch.%'),
          ),
        );
      expect(
        logged.map((r) => `${r.action}:${String(r.user_id)}`).sort(),
      ).toEqual([
        `branch.created:${String(ids.adminB)}`,
        `branch.deleted:${String(ids.super)}`,
      ]);
    });
  });

  describe('password resets', () => {
    it('scope: admin, branch manager, teacher, super', async () => {
      await fresh('s1');
      // admin: any student/parent of its school; never teacher/admin/other school
      expect(
        (await reset('admin', 's2', { method: 'set', password: GOOD })).status,
      ).toBe(200);
      expect((await reset('admin', 'p2', { method: 'link' })).status).toBe(200);
      expect((await reset('admin', 'teacher', { method: 'link' })).status).toBe(
        403,
      );
      expect((await reset('admin', 'bm1', { method: 'link' })).status).toBe(
        403,
      );
      expect((await reset('admin', 'sOther', { method: 'link' })).status).toBe(
        403,
      );
      // branch manager: its branch only
      expect((await reset('bm1', 's1', { method: 'link' })).status).toBe(200);
      expect((await reset('bm1', 's2', { method: 'link' })).status).toBe(403);
      expect((await reset('bm1', 'p2', { method: 'link' })).status).toBe(403);
      // teacher: own class students and their parents
      expect((await reset('teacher', 's1', { method: 'link' })).status).toBe(
        200,
      );
      expect((await reset('teacher', 'p1', { method: 'link' })).status).toBe(
        200,
      );
      expect((await reset('teacher', 's2', { method: 'link' })).status).toBe(
        403,
      );
      expect((await reset('teacher', 'p2', { method: 'link' })).status).toBe(
        403,
      );
      expect((await reset('teacher', 'admin', { method: 'link' })).status).toBe(
        403,
      );
      expect((await reset('teacher2', 's1', { method: 'link' })).status).toBe(
        403,
      );
      // super: admins and branch managers only
      expect((await reset('super', 'admin', { method: 'link' })).status).toBe(
        200,
      );
      expect((await reset('super', 'bm1', { method: 'link' })).status).toBe(
        200,
      );
      expect((await reset('super', 's1', { method: 'link' })).status).toBe(403);
      // students, parents and sales may not use it at all
      await fresh('s1');
      await fresh('admin');
      expect((await reset('s1', 's2', { method: 'link' })).status).toBe(403);
      expect((await reset('sales', 'admin', { method: 'link' })).status).toBe(
        403,
      );
      // an admin can't reset a super admin or another admin
      expect((await reset('admin', 'adminB', { method: 'link' })).status).toBe(
        403,
      );
    });

    it('link: masked address, no email, invited, bad method', async () => {
      await fresh('admin');
      const r = await reset('admin', 's1', { method: 'link' });
      const data = (r.body as { data: { sent_to: string } }).data;
      expect(data.sent_to).toMatch(/^pr\*\*\*@bodhira\.test$/);
      expect(
        (await reset('admin', 'pNoEmail', { method: 'link' })).body,
      ).toMatchObject({ code: 'no_email' });
      expect(
        (await reset('admin', 'sInvited', { method: 'link' })).body,
      ).toMatchObject({ code: 'invited' });
      expect((await reset('admin', 's1', {})).status).toBe(422);
    });

    it('set: strength, must_change_password, sessions revoked, then cleared', async () => {
      await fresh('s1');
      const weak = await reset('admin', 's1', {
        method: 'set',
        password: 'abc',
      });
      expect(weak.status).toBe(422);
      const before = await http().get('/api/v1/auth/me').set(as('s1'));
      expect(before.status).toBe(200);
      const r = await reset('admin', 's1', { method: 'set', password: GOOD });
      expect(r.status).toBe(200);
      expect(JSON.stringify(r.body)).not.toContain(GOOD);
      expect((await http().get('/api/v1/auth/me').set(as('s1'))).status).toBe(
        401,
      );
      const login = await http()
        .post('/api/v1/auth/login')
        .send({ identifier: email('s1'), password: GOOD, device: 'e2e' });
      expect(login.status).toBe(200);
      const body = login.body as {
        data: { token: string; user: { must_change_password: boolean } };
      };
      expect(body.data.user.must_change_password).toBe(true);
      const bearer = { Authorization: `Bearer ${body.data.token}` };
      // /auth/me stays open (the clients show the change screen); other routes answer 403 password_change_required.
      expect((await http().get('/api/v1/auth/me').set(bearer)).status).toBe(
        200,
      );
      const change = await http().post('/api/v1/me/password').set(bearer).send({
        current_password: GOOD,
        password: 'Fresh#Pass2word',
        password_confirmation: 'Fresh#Pass2word',
      });
      expect(change.status).toBe(200);
      const me = await http().get('/api/v1/auth/me').set(bearer);
      expect(
        (me.body as { data: { must_change_password: boolean } }).data
          .must_change_password,
      ).toBe(false);
    });

    it('audit rows carry the method and never the password', async () => {
      const rows = await db
        .select()
        .from(audit_logs)
        .where(
          and(
            eq(audit_logs.action, 'user.password_reset'),
            or(
              eq(audit_logs.user_id, ids.admin),
              eq(audit_logs.user_id, ids.teacher),
            ),
          ),
        );
      expect(rows.length).toBeGreaterThan(3);
      expect(rows.some((r) => r.changes === '{"method":"set"}')).toBe(true);
      expect(rows.every((r) => !String(r.changes).includes(GOOD))).toBe(true);
    });
  });
});
