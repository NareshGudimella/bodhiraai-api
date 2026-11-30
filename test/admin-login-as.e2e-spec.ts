process.env.TZ = 'UTC';

import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { and, eq, inArray } from 'drizzle-orm';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { TokenService } from '../src/auth/token.service';
import { loadEnv } from '../src/config/env';
import { DB, type Db } from '../src/db/db';
import {
  audit_logs,
  branches,
  personal_access_tokens,
  schools,
  users,
  web_handoff_codes,
} from '../src/db/schema';

loadEnv();

/**
 * not in legacy (2026-11-29): an institution admin's "Login as" for its branch managers,
 * switched on per institution by a super admin. Creates its own schools and users and
 * deletes them (and their tokens and audit rows) afterwards.
 */
describe('Institution admin Login as (e2e)', () => {
  let app: NestExpressApplication;
  let db: Db;
  const tag = Math.random().toString(36).slice(2, 8);
  const t: Record<string, string> = {};
  const u: Record<string, { id: bigint }> = {};
  const createdUsers: bigint[] = [];
  const createdSchools: bigint[] = [];
  let schoolId: bigint;
  const as = (who: string) => ({ Authorization: `Bearer ${t[who]}` });
  const http = () => request(app.getHttpServer());
  const loginAs = (who: string, target: string) =>
    http()
      .post(`/api/v1/admin/branches/managers/${u[target].id}/impersonate`)
      .set(as(who));
  const toggle = (who: string, enabled: boolean) =>
    http()
      .patch(`/api/v1/super/schools/${schoolId}/login-as`)
      .set(as(who))
      .send({ enabled });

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
    const mkSchool = async (name: string) => {
      const [s] = await db
        .insert(schools)
        .values({
          name: `${name} ${tag}`,
          slug: `${name.toLowerCase()}-${tag}`,
          code: `LA${name.slice(0, 2).toUpperCase()}${tag.toUpperCase()}`,
          max_branches: 2,
          created_at: now,
          updated_at: now,
        })
        .returning();
      createdSchools.push(s.id);
      return s.id;
    };
    schoolId = await mkSchool('Loginas');
    const other = await mkSchool('Other');
    const [branch] = await db
      .insert(branches)
      .values({
        school_id: schoolId,
        name: `North ${tag}`,
        created_at: now,
        updated_at: now,
      })
      .returning();
    for (const [who, role, school, status] of [
      ['admin', 'admin', schoolId, 'active'],
      ['manager', 'branch_manager', schoolId, 'active'],
      ['idleManager', 'branch_manager', schoolId, 'inactive'],
      ['teacher', 'teacher', schoolId, 'active'],
      ['otherManager', 'branch_manager', other, 'active'],
      ['accounts', 'accounts', null, 'active'],
    ] as const) {
      const [row] = await db
        .insert(users)
        .values({
          name: `La ${who} ${tag}`,
          email: `loginas-${tag}-${who}@bodhira.test`,
          password: 'x',
          role,
          status,
          school_id: school,
          branch_id:
            role === 'branch_manager' && school === schoolId ? branch.id : null,
          created_at: now,
          updated_at: now,
        })
        .returning();
      createdUsers.push(row.id);
      u[who] = row;
      t[who] = await tokens.issue(row, 'e2e', [`role:${role}`]);
    }
    const superUser = (await db.query.users.findFirst({
      where: eq(users.email, 'super@bodhira.test'),
    }))!;
    t.super = await tokens.issue(superUser, 'e2e', ['role:super_admin']);
  });

  afterAll(async () => {
    if (db) {
      const superUser = await db.query.users.findFirst({
        where: eq(users.email, 'super@bodhira.test'),
      });
      await db
        .delete(web_handoff_codes)
        .where(inArray(web_handoff_codes.user_id, createdUsers));
      await db
        .delete(personal_access_tokens)
        .where(inArray(personal_access_tokens.tokenable_id, createdUsers));
      if (superUser)
        await db
          .delete(personal_access_tokens)
          .where(
            and(
              eq(personal_access_tokens.tokenable_id, superUser.id),
              eq(personal_access_tokens.name, 'e2e'),
            ),
          );
      await db
        .delete(audit_logs)
        .where(inArray(audit_logs.user_id, createdUsers));
      await db
        .delete(audit_logs)
        .where(inArray(audit_logs.subject_id, createdSchools));
      await db.delete(users).where(inArray(users.id, createdUsers));
      await db
        .delete(branches)
        .where(inArray(branches.school_id, createdSchools));
      await db.delete(schools).where(inArray(schools.id, createdSchools));
    }
    await app?.close();
  });

  it('is off by default', async () => {
    const list = await http()
      .get('/api/v1/admin/branches')
      .set(as('admin'))
      .expect(200);
    expect(list.body.data.login_as).toBe(false);
    const { body } = await loginAs('admin', 'manager').expect(403);
    expect(body.message).toMatch(/not enabled/);
    const detail = await http()
      .get(`/api/v1/super/schools/${schoolId}`)
      .set(as('super'))
      .expect(200);
    expect(detail.body.data.admin_login_as).toBe(false);
  });

  it('only a super admin can switch it', async () => {
    await toggle('accounts', true).expect(403);
    await toggle('admin', true).expect(403);
    await http()
      .patch(`/api/v1/super/schools/${schoolId}/login-as`)
      .set(as('super'))
      .send({ enabled: 'maybe' })
      .expect(422);
    const { body } = await toggle('super', true).expect(200);
    expect(body.data.admin_login_as).toBe(true);
    const detail = await http()
      .get(`/api/v1/super/schools/${schoolId}`)
      .set(as('super'))
      .expect(200);
    expect(detail.body.data.admin_login_as).toBe(true);
  });

  it('signs the admin in as its own active branch manager, audited', async () => {
    const { body } = await loginAs('admin', 'manager').expect(200);
    expect(body.data.user.role).toBe('branch_manager');
    expect(body.data.user.id).toBe(Number(u.manager.id));
    const home = await http()
      .get('/api/v1/admin/home')
      .set({ Authorization: `Bearer ${body.data.token}` })
      .expect(200);
    expect(home.body.data).toBeTruthy();
    const audit = await db.query.audit_logs.findFirst({
      where: and(
        eq(audit_logs.user_id, u.admin.id),
        eq(audit_logs.action, 'user.impersonate'),
      ),
    });
    expect(audit?.subject_id).toBe(u.manager.id);
  });

  // security: a 1-hour Login as session can't mint a normal web session (web handoff).
  it("can't be turned into a normal session", async () => {
    const { body } = await loginAs('admin', 'manager').expect(200);
    const res = await http()
      .post('/api/v1/auth/web-handoff')
      .set({ Authorization: `Bearer ${body.data.token}` })
      .send({ next: '/admin' })
      .expect(403);
    expect(res.body.code).toBe('impersonation');
    await http()
      .post('/api/v1/auth/web-handoff')
      .set(as('manager'))
      .send({ next: '/admin' })
      .expect(200);
  });

  it('refuses anyone else', async () => {
    await loginAs('admin', 'teacher').expect(404);
    await loginAs('admin', 'otherManager').expect(404);
    await loginAs('admin', 'idleManager').expect(422);
    await loginAs('manager', 'manager').expect(403); // branch managers can't use it
  });

  it('stops once turned off', async () => {
    await toggle('super', false).expect(200);
    await loginAs('admin', 'manager').expect(403);
  });
});
