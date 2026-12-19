process.env.TZ = 'UTC';

import { randomBytes } from 'node:crypto';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { and, eq, inArray, like } from 'drizzle-orm';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { hashPassword } from '../src/auth/password';
import { TokenService } from '../src/auth/token.service';
import { loadEnv } from '../src/config/env';
import { DB, type Db } from '../src/db/db';
import {
  audit_logs,
  class_student,
  classes,
  personal_access_tokens,
  schools,
  users,
} from '../src/db/schema';
import type { schools as School } from '../src/db/types';

loadEnv();

const tag = randomBytes(3).toString('hex');

/**
 * not in legacy (2026-12-06): a password someone else sets is temporary
 * (`must_change_password`, audited `user.password_set`), and until it is
 * changed every authenticated route but the change-password flow answers
 * 403 `password_change_required`.
 */
jest.setTimeout(60_000);

describe('Password change required (e2e)', () => {
  let app: NestExpressApplication;
  let db: Db;
  let tokens: TokenService;
  let school: School;
  let cls: typeof classes.$inferSelect;
  const ids: Record<string, bigint> = {};
  const t: Record<string, string> = {};
  const http = () => request(app.getHttpServer());
  const as = (who: string) => ({ Authorization: `Bearer ${t[who]}` });
  const email = (k: string) => `pcr-${tag}-${k}@bodhira.test`;
  const stamps = { created_at: new Date(), updated_at: new Date() };
  const OLD = 'Old#Pass1word';
  const TEMP = 'Temp#Pass9word';
  const flag = async (id: bigint) =>
    (await db.query.users.findFirst({ where: eq(users.id, id) }))!
      .must_change_password;
  const passwordSets = (id: bigint) =>
    db
      .select()
      .from(audit_logs)
      .where(
        and(
          eq(audit_logs.action, 'user.password_set'),
          eq(audit_logs.subject_id, id),
        ),
      );

  async function mk(
    who: string,
    role: string,
    schoolId: bigint | null,
    extra: Partial<typeof users.$inferInsert> = {},
  ) {
    const [u] = await db
      .insert(users)
      .values({
        name: `PCR ${who}`,
        email: email(who),
        password: await hashPassword(OLD),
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
    [school] = await db
      .insert(schools)
      .values({
        name: `PCR ${tag}`,
        slug: `pcr-${tag}`,
        code: `PCR${tag.toUpperCase()}`,
        max_students: 100,
        ...stamps,
      })
      .returning();
    await mk('super', 'super_admin', null);
    await mk('admin', 'admin', school.id);
    await mk('teacher', 'teacher', school.id);
    await mk('s1', 'student', school.id);
    await mk('s2', 'student', school.id);
    await mk('flagged', 'teacher', school.id, { must_change_password: true });
    [cls] = await db
      .insert(classes)
      .values({
        school_id: school.id,
        grade: '9',
        section: tag,
        name: `PCR ${tag}`,
        class_teacher_id: ids.teacher,
        ...stamps,
      } as typeof classes.$inferInsert)
      .returning();
    await db
      .insert(class_student)
      .values({ class_id: cls.id, student_id: ids.s2, ...stamps });
  });

  afterAll(async () => {
    if (db) {
      const mine = await db
        .select({ id: users.id })
        .from(users)
        .where(like(users.email, `pcr-${tag}-%`));
      const uids = mine.map((r) => r.id);
      if (uids.length) {
        await db.delete(audit_logs).where(inArray(audit_logs.user_id, uids));
        await db
          .delete(personal_access_tokens)
          .where(inArray(personal_access_tokens.tokenable_id, uids));
      }
      if (school) {
        await db.delete(classes).where(eq(classes.school_id, school.id));
        await db.delete(users).where(eq(users.school_id, school.id));
      }
      if (uids.length) await db.delete(users).where(inArray(users.id, uids));
      if (school) await db.delete(schools).where(eq(schools.id, school.id));
    }
    await app?.close();
  });

  describe('who sets the flag', () => {
    it('admin edit: for someone else, not for their own password', async () => {
      const edit = (target: string, role: string) =>
        http()
          .patch(`/api/v1/admin/users/${ids[target]}`)
          .set(as('admin'))
          .send({
            name: `PCR ${target}`,
            email: email(target),
            role,
            password: TEMP,
          });
      expect((await edit('s1', 'student')).status).toBe(200);
      expect(await flag(ids.s1)).toBe(true);
      const rows = await passwordSets(ids.s1);
      expect(rows).toHaveLength(1);
      expect(rows[0].user_id).toBe(ids.admin);
      expect(String(rows[0].changes)).not.toContain(TEMP);
      expect((await edit('admin', 'admin')).status).toBe(200);
      expect(await flag(ids.admin)).toBe(false);
      expect(await passwordSets(ids.admin)).toHaveLength(0);
    });

    it('teacher roster: add and update with a password', async () => {
      const add = await http()
        .post(`/api/v1/teacher/classes/${cls.id}/students`)
        .set(as('teacher'))
        .send({ name: 'PCR new', email: email('new'), password: TEMP });
      expect(add.status).toBe(201);
      const created = BigInt((add.body as { data: { id: number } }).data.id);
      expect(await flag(created)).toBe(true);
      expect(await passwordSets(created)).toHaveLength(1);
      const upd = await http()
        .put(`/api/v1/teacher/classes/${cls.id}/students/${ids.s2}`)
        .set(as('teacher'))
        .send({ name: 'PCR s2', email: email('s2'), password: TEMP });
      expect(upd.status).toBe(200);
      expect(await flag(ids.s2)).toBe(true);
      expect(await passwordSets(ids.s2)).toHaveLength(1);
    });

    it('super admin: staff create and update, school admin create', async () => {
      const staff = await http()
        .post('/api/v1/super/staff')
        .set(as('super'))
        .send({
          name: 'PCR staff',
          email: email('staff'),
          role: 'sales',
          password: TEMP,
        });
      expect(staff.status).toBe(201);
      const sid = BigInt((staff.body as { data: { id: number } }).data.id);
      expect(await flag(sid)).toBe(true);
      await db
        .update(users)
        .set({ must_change_password: false })
        .where(eq(users.id, sid));
      const upd = await http()
        .patch(`/api/v1/super/staff/${sid}`)
        .set(as('super'))
        .send({
          name: 'PCR staff',
          email: email('staff'),
          role: 'sales',
          password: TEMP,
        });
      expect(upd.status).toBe(200);
      expect(await flag(sid)).toBe(true);
      expect(await passwordSets(sid)).toHaveLength(2);

      const adm = await http()
        .post(`/api/v1/super/schools/${school.id}/admins`)
        .set(as('super'))
        .send({ name: 'PCR admin2', email: email('admin2'), password: TEMP });
      expect(adm.status).toBe(201);
      const aid = BigInt((adm.body as { data: { id: number } }).data.id);
      expect(await flag(aid)).toBe(true);
      expect(await passwordSets(aid)).toHaveLength(1);
      const created = await db
        .select()
        .from(audit_logs)
        .where(
          and(
            eq(audit_logs.action, 'school_admin.created'),
            eq(audit_logs.subject_id, aid),
          ),
        );
      expect(created).toHaveLength(1);
      expect(String(created[0].changes)).not.toContain(TEMP);
    });
  });

  describe('the guard', () => {
    it('refuses other routes with the contract body', async () => {
      const r = await http().get('/api/v1/teacher/home').set(as('flagged'));
      expect(r.status).toBe(403);
      expect(r.body).toEqual({
        success: false,
        code: 'password_change_required',
        message: 'Change your password to continue.',
      });
    });

    it('lets the change-password flow and public routes through', async () => {
      for (const path of [
        '/auth/me',
        '/auth/sessions',
        '/me/notifications',
        '/me/preferences',
      ])
        expect(
          (await http().get(`/api/v1${path}`).set(as('flagged'))).status,
        ).toBe(200);
      expect(
        (await http().get('/api/v1/pricing').set(as('flagged'))).status,
      ).toBe(200);
    });

    it('a Login-as session is not blocked', async () => {
      const imp = await http()
        .post(`/api/v1/super/users/${ids.flagged}/impersonate`)
        .set(as('super'));
      expect(imp.status).toBe(200);
      const bearer = {
        Authorization: `Bearer ${(imp.body as { data: { token: string } }).data.token}`,
      };
      expect(
        (await http().get('/api/v1/teacher/home').set(bearer)).status,
      ).toBe(200);
    });

    it('changing the password lifts the block', async () => {
      const change = await http()
        .post('/api/v1/me/password')
        .set(as('flagged'))
        .send({
          current_password: OLD,
          password: 'Fresh#Pass2word',
          password_confirmation: 'Fresh#Pass2word',
        });
      expect(change.status).toBe(200);
      expect(await flag(ids.flagged)).toBe(false);
      expect(
        (await http().get('/api/v1/teacher/home').set(as('flagged'))).status,
      ).toBe(200);
      expect(
        (await http().post('/api/v1/auth/logout').set(as('flagged'))).status,
      ).toBe(200);
    });
  });
});
