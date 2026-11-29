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
  personal_access_tokens,
  schools,
  users,
} from '../src/db/schema';
import { sessionIdOf } from './session-id';

loadEnv();

/**
 * not in legacy (2026-11-29): Settings → Sessions (list, sign one out, sign out others)
 * and Settings → Institution (read; contact details editable by the admin only).
 * Creates its own school and users and deletes them afterwards.
 */
describe('Settings: sessions and institution (e2e)', () => {
  let app: NestExpressApplication;
  let db: Db;
  let tokens: TokenService;
  const tag = Math.random().toString(36).slice(2, 8);
  const u: Record<string, { id: bigint }> = {};
  const createdUsers: bigint[] = [];
  let schoolId: bigint;
  const http = () => request(app.getHttpServer());
  const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
  const issue = (who: string, role: string, device = 'web') =>
    tokens.issue(u[who] as never, device, [`role:${role}`]);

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
    const now = new Date();
    const [s] = await db
      .insert(schools)
      .values({
        name: `Settings ${tag}`,
        slug: `settings-${tag}`,
        code: `ST${tag.toUpperCase()}`,
        city: 'Pune',
        created_at: now,
        updated_at: now,
      })
      .returning();
    schoolId = s.id;
    for (const [who, role] of [
      ['admin', 'admin'],
      ['teacher', 'teacher'],
      ['other', 'admin'],
    ] as const) {
      const [row] = await db
        .insert(users)
        .values({
          name: `St ${who} ${tag}`,
          email: `settings-${tag}-${who}@bodhira.test`,
          password: 'x',
          role,
          status: 'active',
          school_id: who === 'other' ? null : schoolId,
          created_at: now,
          updated_at: now,
        })
        .returning();
      u[who] = row;
      createdUsers.push(row.id);
    }
  });

  afterAll(async () => {
    if (db) {
      await db
        .delete(personal_access_tokens)
        .where(inArray(personal_access_tokens.tokenable_id, createdUsers));
      await db
        .delete(audit_logs)
        .where(inArray(audit_logs.user_id, createdUsers));
      await db.delete(users).where(inArray(users.id, createdUsers));
      await db.delete(schools).where(eq(schools.id, schoolId));
    }
    await app?.close();
  });

  it('lists, signs out one and signs out the other sessions', async () => {
    const a = await issue('admin', 'admin');
    const b = await issue('admin', 'admin', 'api');
    const list = (
      await http().get('/api/v1/auth/sessions').set(bearer(a)).expect(200)
    ).body.data as { id: number; current: boolean; device: string }[];
    expect(list).toHaveLength(2);
    expect(list.filter((s) => s.current)).toHaveLength(1);
    const bId = Number(sessionIdOf(b));
    // Someone else's session can't be touched.
    const theirs = await issue('teacher', 'teacher');
    await http()
      .delete(`/api/v1/auth/sessions/${sessionIdOf(theirs)}`)
      .set(bearer(a))
      .expect(404);
    await http().get('/api/v1/auth/sessions').set(bearer(theirs)).expect(200);
    await http()
      .delete(`/api/v1/auth/sessions/${bId}`)
      .set(bearer(a))
      .expect(200);
    await http().get('/api/v1/auth/sessions').set(bearer(b)).expect(401);
    const c = await issue('admin', 'admin', 'api');
    await http().post('/api/v1/auth/logout-others').set(bearer(a)).expect(200);
    await http().get('/api/v1/auth/sessions').set(bearer(c)).expect(401);
    const left = (
      await http().get('/api/v1/auth/sessions').set(bearer(a)).expect(200)
    ).body.data;
    expect(left).toHaveLength(1);
  });

  it('shows the institution and lets only its admin edit contact details', async () => {
    const a = await issue('admin', 'admin');
    const show = (
      await http().get('/api/v1/admin/school').set(bearer(a)).expect(200)
    ).body.data;
    expect(show).toMatchObject({
      name: `Settings ${tag}`,
      city: 'Pune',
      admin_login_as: false,
    });
    await http()
      .patch('/api/v1/admin/school')
      .set(bearer(a))
      .send({ phone: '12' })
      .expect(422);
    await http()
      .patch('/api/v1/admin/school')
      .set(bearer(a))
      .send({ city: 'Mumbai', address: '  1 Main Road ' })
      .expect(200);
    const row = (await db.query.schools.findFirst({
      where: eq(schools.id, schoolId),
    }))!;
    expect([row.city, row.address, row.name]).toEqual([
      'Mumbai',
      '1 Main Road',
      `Settings ${tag}`,
    ]);
    // Only the fields sent change; name can't be changed here.
    await http()
      .patch('/api/v1/admin/school')
      .set(bearer(a))
      .send({ name: 'Hacked' })
      .expect(200);
    expect(
      (await db.query.schools.findFirst({ where: eq(schools.id, schoolId) }))!
        .name,
    ).toBe(`Settings ${tag}`);
    const audit = await db.query.audit_logs.findFirst({
      where: and(
        eq(audit_logs.user_id, u.admin.id),
        eq(audit_logs.action, 'school.contact_updated'),
      ),
    });
    expect(audit).toBeTruthy();
    await http()
      .patch('/api/v1/admin/school')
      .set(bearer(await issue('teacher', 'teacher')))
      .send({ city: 'X' })
      .expect(403);
    await http()
      .get('/api/v1/admin/school')
      .set(bearer(await issue('other', 'admin')))
      .expect(403);
  });
});
