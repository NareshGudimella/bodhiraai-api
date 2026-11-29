process.env.TZ = 'UTC';

import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { eq, inArray } from 'drizzle-orm';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { hashPassword } from '../src/auth/password';
import { TokenService } from '../src/auth/token.service';
import { loadEnv } from '../src/config/env';
import { DB, type Db } from '../src/db/db';
import { personal_access_tokens, users } from '../src/db/schema';
import { sessionIdOf } from './session-id';

loadEnv();

type Pair = {
  token: string;
  access_token: string;
  refresh_token: string;
  expires_in: number;
};

/**
 * not in legacy (2026-11-29): sign-in sessions with a 15-minute access JWT and an opaque,
 * rotating refresh token. Its own users (school-less teachers), deleted afterwards.
 */
describe('Sessions: access and refresh tokens (e2e)', () => {
  let app: NestExpressApplication;
  let db: Db;
  let tokens: TokenService;
  const tag = Math.random().toString(36).slice(2, 8);
  const created: bigint[] = [];
  const http = () => request(app.getHttpServer());
  const me = (access: string) =>
    http()
      .get('/api/v1/auth/me')
      .set({ Authorization: `Bearer ${access}` });
  const refresh = (refresh_token: unknown) =>
    http().post('/api/v1/auth/refresh').send({ refresh_token });

  let n = 0;
  async function mkUser() {
    n += 1;
    const now = new Date();
    const [row] = await db
      .insert(users)
      .values({
        name: `Sess ${n}`,
        email: `sess-${tag}-${n}@bodhira.test`,
        password: await hashPassword('Password-123'),
        role: 'teacher',
        status: 'active',
        created_at: now,
        updated_at: now,
      })
      .returning();
    created.push(row.id);
    return row;
  }
  const login = async (email: string, device = 'web') =>
    (
      await http()
        .post('/api/v1/auth/login')
        .send({ identifier: email, password: 'Password-123', device })
        .expect(200)
    ).body.data as Pair;
  const row = (access: string) =>
    db.query.personal_access_tokens.findFirst({
      where: eq(personal_access_tokens.id, sessionIdOf(access)),
    });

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
  });

  afterAll(async () => {
    if (db && created.length) {
      await db
        .delete(personal_access_tokens)
        .where(inArray(personal_access_tokens.tokenable_id, created));
      await db.delete(users).where(inArray(users.id, created));
    }
    await app?.close();
  });

  it('signs in with a 15-minute access JWT and an opaque refresh token; nothing else is a bearer', async () => {
    const u = await mkUser();
    const p = await login(u.email!);
    expect(p.token).toBe(p.access_token);
    expect(p.expires_in).toBe(900);
    expect(p.refresh_token).toMatch(/^\d+\.[\w-]{43}$/);
    await me(p.access_token).expect(200);
    // The refresh token never works as a bearer, nor does a long-lived token of the old kind.
    await me(p.refresh_token).expect(401);
    const now = new Date();
    const [old] = await db
      .insert(personal_access_tokens)
      .values({
        tokenable_type: 'App\\Models\\User',
        tokenable_id: u.id,
        name: 'android',
        token: 'a'.repeat(64),
        created_at: now,
        updated_at: now,
      })
      .returning({ id: personal_access_tokens.id });
    await me(`${old.id}|${'x'.repeat(40)}`).expect(401);
    // The old row is cleaned up by the purge.
    await tokens.purgeExpired();
    expect(
      await db.query.personal_access_tokens.findFirst({
        where: eq(personal_access_tokens.id, old.id),
      }),
    ).toBeUndefined();
    await me(p.access_token).expect(200);
    const bad = await refresh('nonsense').expect(401);
    expect(bad.body).toMatchObject({ success: false, code: 'session_expired' });
  });

  it('rotates the refresh token; parallel refreshes share the new one; a stale copy ends the session', async () => {
    const u = await mkUser();
    const p = await login(u.email!);
    // Five at once with the same token (tabs, parallel requests): one rotation, same result.
    const many = await Promise.all(
      Array.from({ length: 5 }, () => refresh(p.refresh_token)),
    );
    expect(many.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    const next = new Set(many.map((r) => (r.body.data as Pair).refresh_token));
    expect(next.size).toBe(1);
    const p2 = many[0].body.data as Pair;
    expect(p2.refresh_token).not.toBe(p.refresh_token);
    expect(sessionIdOf(p2.access_token)).toBe(sessionIdOf(p.access_token));
    await me(p2.access_token).expect(200);

    // After the grace window the replaced token is a replay: the whole session ends.
    await db
      .update(personal_access_tokens)
      .set({ rotated_at: new Date(Date.now() - 60_000) })
      .where(eq(personal_access_tokens.id, sessionIdOf(p.access_token)));
    await refresh(p.refresh_token).expect(401);
    await refresh(p2.refresh_token).expect(401);
    await me(p2.access_token).expect(401);
  });

  it('gives the current role on refresh, and blocking ends every session at once', async () => {
    const u = await mkUser();
    const a = await login(u.email!);
    const b = await login(u.email!, 'ios');
    await db.update(users).set({ role: 'parent' }).where(eq(users.id, u.id));
    // The role applies at once (the user is read on every request)...
    expect((await me(a.access_token).expect(200)).body.data.role).toBe(
      'parent',
    );
    // ...and the next access token carries it.
    const r = (await refresh(a.refresh_token).expect(200)).body.data as Pair;
    const claims = JSON.parse(
      Buffer.from(r.access_token.split('.')[1], 'base64url').toString(),
    ) as { role: string };
    expect(claims.role).toBe('parent');

    await db.update(users).set({ status: 'blocked' }).where(eq(users.id, u.id));
    await me(r.access_token).expect(401);
    await refresh(b.refresh_token).expect(401);
    expect(
      await db.$count(
        personal_access_tokens,
        eq(personal_access_tokens.tokenable_id, u.id),
      ),
    ).toBe(0);
  });

  it('ends the session on sign-out; refreshing extends idle time but never the end', async () => {
    const u = await mkUser();
    const p = await login(u.email!);
    const before = (await row(p.access_token))!;
    await db
      .update(personal_access_tokens)
      .set({ last_used_at: new Date(Date.now() - 10 * 86_400_000) })
      .where(eq(personal_access_tokens.id, before.id));
    const r = (await refresh(p.refresh_token).expect(200)).body.data as Pair;
    const after = (await row(r.access_token))!;
    expect(after.expires_at!.getTime()).toBe(before.expires_at!.getTime());
    expect(Date.now() - after.last_used_at!.getTime()).toBeLessThan(60_000);

    await http()
      .post('/api/v1/auth/logout')
      .set({ Authorization: `Bearer ${r.access_token}` })
      .expect(200);
    await me(r.access_token).expect(401);
    await refresh(r.refresh_token).expect(401);
  });

  it('keeps a login-as session to one hour, refreshes or not', async () => {
    const u = await mkUser();
    const s = await tokens.issueSession(u, 'impersonation', 3600_000);
    const r = (await row(s.access_token))!;
    expect(
      Math.round((r.expires_at!.getTime() - r.created_at!.getTime()) / 60_000),
    ).toBe(60);
    const next = (await refresh(s.refresh_token).expect(200)).body.data as Pair;
    expect((await row(next.access_token))!.expires_at!.getTime()).toBe(
      r.expires_at!.getTime(),
    );
    await db
      .update(personal_access_tokens)
      .set({ expires_at: new Date(Date.now() - 1000) })
      .where(eq(personal_access_tokens.id, r.id));
    await me(next.access_token).expect(401);
    await refresh(next.refresh_token).expect(401);
  });
});
