process.env.TZ = 'UTC';

import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { eq, inArray } from 'drizzle-orm';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { TokenService } from '../src/auth/token.service';
import { loadEnv } from '../src/config/env';
import { DB, type Db } from '../src/db/db';
import { personal_access_tokens, users } from '../src/db/schema';
import { IMPERSONATION_DEVICE } from '../src/super/impersonation.controller';
import { sessionIdOf } from './session-id';

loadEnv();

/**
 * not in legacy (2026-11-29): display preferences on the account. Uses the demo student
 * (in class 1, taught by the demo teacher); their original value is put back afterwards.
 */
describe('Account display preferences (e2e)', () => {
  let app: NestExpressApplication;
  let db: Db;
  let student: typeof users.$inferSelect;
  let original: unknown;
  const t: Record<string, string> = {};
  const issued: bigint[] = [];
  const as = (who: string) => ({ Authorization: `Bearer ${t[who]}` });
  const http = () => request(app.getHttpServer());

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
    student = (await db.query.users.findFirst({
      where: eq(users.email, 'student@bodhira.test'),
    }))!;
    original = student.preferences;
    await db
      .update(users)
      .set({ preferences: null })
      .where(eq(users.id, student.id));
    const teacher = (await db.query.users.findFirst({
      where: eq(users.email, 'teacher@bodhira.test'),
    }))!;
    for (const [who, user, device] of [
      ['student', student, 'e2e'],
      ['viewer', student, IMPERSONATION_DEVICE],
      ['teacher', teacher, 'e2e'],
    ] as const) {
      t[who] = await tokens.issue(user, device, [`role:${user.role}`]);
      issued.push(sessionIdOf(t[who]));
    }
  });

  afterAll(async () => {
    if (db) {
      await db
        .update(users)
        .set({ preferences: original as never })
        .where(eq(users.id, student.id));
      await db
        .delete(personal_access_tokens)
        .where(inArray(personal_access_tokens.id, issued));
    }
    await app?.close();
  });

  it('saves theme and card style on the account, merging and validating', async () => {
    const get = () => http().get('/api/v1/me/preferences').set(as('student'));
    expect((await get().expect(200)).body.data).toEqual({});
    await http()
      .patch('/api/v1/me/preferences')
      .set(as('student'))
      .send({ theme: 'dark' })
      .expect(200);
    await http()
      .patch('/api/v1/me/preferences')
      .set(as('student'))
      .send({ cards: 'colorful' })
      .expect(200);
    expect((await get().expect(200)).body.data).toEqual({
      theme: 'dark',
      cards: 'colorful',
    });
    const bad = await http()
      .patch('/api/v1/me/preferences')
      .set(as('student'))
      .send({ theme: 'neon' })
      .expect(422);
    expect(Object.keys(bad.body.errors)).toEqual(['theme']);
    await http()
      .patch('/api/v1/me/preferences')
      .set(as('student'))
      .send({})
      .expect(422);
    await http().get('/api/v1/me/preferences').expect(401);
  });

  it('is read-only while viewing as the user (login-as)', async () => {
    await http().get('/api/v1/me/preferences').set(as('viewer')).expect(200);
    const r = await http()
      .patch('/api/v1/me/preferences')
      .set(as('viewer'))
      .send({ theme: 'light' })
      .expect(403);
    expect(r.body.message).toMatch(/viewing as another user/);
  });

  it('stays out of the user payloads (legacy keys unchanged)', async () => {
    const me = (
      await http().get('/api/v1/auth/me').set(as('student')).expect(200)
    ).body.data as Record<string, unknown>;
    expect(me).not.toHaveProperty('preferences');
    const cls = (
      await http()
        .get('/api/v1/teacher/classes/1')
        .set(as('teacher'))
        .expect(200)
    ).body.data.class as { students: Record<string, unknown>[] };
    expect(cls.students.length).toBeGreaterThan(0);
    expect(cls.students.every((s) => !('preferences' in s))).toBe(true);
  });
});
