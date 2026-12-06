process.env.TZ = 'UTC';

import { generateKeyPairSync, createVerify } from 'node:crypto';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { eq, inArray } from 'drizzle-orm';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { hashPassword } from '../src/auth/password';
import { loadEnv } from '../src/config/env';
import { DB, type Db } from '../src/db/db';
import { device_tokens, notifications, users } from '../src/db/schema';
import { NotificationService } from '../src/notification/notification.service';
import { stubIntegrations } from './integrations';

loadEnv();

const { publicKey, privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const SERVICE_ACCOUNT = JSON.stringify({
  type: 'service_account',
  project_id: 'bodhira-test',
  client_email: 'push@bodhira-test.iam.gserviceaccount.com',
  private_key: privateKey,
});

/** not in legacy (2026-12-06): device registration and FCM pushes. Its own users, deleted afterwards. */
describe('Push devices (e2e)', () => {
  let app: NestExpressApplication;
  let db: Db;
  let fw: ReturnType<typeof stubIntegrations>;
  const tag = Math.random().toString(36).slice(2, 8);
  const created: bigint[] = [];
  const http = () => request(app.getHttpServer());
  const V1 = '/api/v1';
  let fcmStatus: Record<string, { status: number; body: object }> = {};
  let fetchSpy: jest.SpiedFunction<typeof fetch>;
  const realFetch = global.fetch;
  const fcmCalls: { url: string; body: any; auth: string }[] = [];
  const oauthCalls: URLSearchParams[] = [];

  let n = 0;
  async function mkUser() {
    n += 1;
    const now = new Date();
    const [row] = await db
      .insert(users)
      .values({
        name: `Push ${n}`,
        email: `push-${tag}-${n}@bodhira.test`,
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
  const login = async (email: string, device = 'android') =>
    `Bearer ${
      (
        await http()
          .post(`${V1}/auth/login`)
          .send({ identifier: email, password: 'Password-123', device })
          .expect(200)
      ).body.data.token
    }`;
  const rows = (id: bigint) =>
    db.query.device_tokens.findMany({ where: eq(device_tokens.user_id, id) });
  const waitFor = async (cond: () => boolean) => {
    for (let i = 0; i < 100 && !cond(); i++)
      await new Promise((r) => setTimeout(r, 50));
  };
  const notify = (ids: bigint[]) =>
    app.get(NotificationService).notifyMany(ids, 'NewSubmission', {
      type: 'submission.received',
      icon: '📥',
      title: 'New submission',
      body: 'x'.repeat(300),
      meta: { assignment_id: 7, student_id: 9, note: null },
      url: 'https://example.test/teacher/assignments/7',
    });

  beforeAll(async () => {
    const mod = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = mod.createNestApplication<NestExpressApplication>();
    configureApp(app);
    await app.init();
    db = app.get(DB);
    fw = stubIntegrations(app);
    fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockImplementation(async (input, init) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (url === 'https://oauth2.googleapis.com/token') {
          oauthCalls.push(init?.body as URLSearchParams);
          return new Response(
            JSON.stringify({ access_token: 'ya29.fake', expires_in: 3600 }),
          );
        }
        if (url.startsWith('https://fcm.googleapis.com/')) {
          const body = JSON.parse(init?.body as string);
          fcmCalls.push({
            url,
            body,
            auth: (init?.headers as Record<string, string>).Authorization,
          });
          const r = fcmStatus[body.message.token];
          return new Response(JSON.stringify(r?.body ?? { name: 'm/1' }), {
            status: r?.status ?? 200,
          });
        }
        return realFetch(input, init);
      });
  });

  afterAll(async () => {
    fetchSpy.mockRestore();
    if (created.length) {
      await db
        .delete(notifications)
        .where(inArray(notifications.notifiable_id, created));
      await db.delete(users).where(inArray(users.id, created));
    }
    await app.close();
  });

  beforeEach(() => {
    fcmCalls.length = 0;
    fcmStatus = {};
    fw.reset('firebase');
  });

  it('registers, upserts, moves between users and deletes', async () => {
    const a = await mkUser();
    const b = await mkUser();
    const ha = await login(a.email!);
    const hb = await login(b.email!);
    const tok = `tok-${tag}-1`;

    const r1 = await http()
      .post(`${V1}/me/devices`)
      .set('Authorization', ha)
      .send({ token: tok, platform: 'android', app_version: '1.2.3' })
      .expect(200);
    expect(r1.body).toMatchObject({
      success: true,
      message: 'Device registered.',
    });
    const id = r1.body.data.id;
    const r2 = await http()
      .post(`${V1}/me/devices`)
      .set('Authorization', ha)
      .send({ token: tok, platform: 'android' })
      .expect(200);
    expect(r2.body.data.id).toBe(id);
    expect(await rows(a.id)).toHaveLength(1);

    await http()
      .post(`${V1}/me/devices`)
      .set('Authorization', hb)
      .send({ token: tok, platform: 'ios' })
      .expect(200);
    expect(await rows(a.id)).toHaveLength(0);
    expect((await rows(b.id))[0]).toMatchObject({
      token: tok,
      platform: 'ios',
    });

    // Only the caller's own row is removed; unknown tokens are still 200.
    const del = (h: string, token: string) =>
      http().delete(`${V1}/me/devices`).set('Authorization', h).send({ token });
    await del(ha, tok).expect(200);
    expect(await rows(b.id)).toHaveLength(1);
    const d = await del(hb, tok).expect(200);
    expect(d.body.message).toBe('Device removed.');
    expect(await rows(b.id)).toHaveLength(0);
    await del(hb, 'unknown').expect(200);
  });

  it('validates with Laravel-style 422s', async () => {
    const a = await mkUser();
    const h = await login(a.email!);
    const res = await http()
      .post(`${V1}/me/devices`)
      .set('Authorization', h)
      .send({ platform: 'web', app_version: 'x'.repeat(21) })
      .expect(422);
    expect(Object.keys(res.body.errors).sort()).toEqual([
      'app_version',
      'platform',
      'token',
    ]);
    await http()
      .post(`${V1}/me/devices`)
      .set('Authorization', h)
      .send({ token: 'x'.repeat(4097), platform: 'ios' })
      .expect(422);
    await http().delete(`${V1}/me/devices`).set('Authorization', h).expect(422);
  });

  it('removes the tokens of a session when it signs out', async () => {
    const a = await mkUser();
    const h1 = await login(a.email!);
    const h2 = await login(a.email!);
    for (const [h, t] of [
      [h1, 'one'],
      [h2, 'two'],
    ] as const)
      await http()
        .post(`${V1}/me/devices`)
        .set('Authorization', h)
        .send({ token: `lo-${tag}-${t}`, platform: 'android' })
        .expect(200);
    await http().post(`${V1}/auth/logout`).set('Authorization', h1).expect(200);
    expect((await rows(a.id)).map((r) => r.token)).toEqual([`lo-${tag}-two`]);
    await http()
      .post(`${V1}/auth/logout-all`)
      .set('Authorization', h2)
      .expect(200);
    expect(await rows(a.id)).toHaveLength(0);
  });

  it('pushes a created notification to every device, with the right payload', async () => {
    const a = await mkUser();
    const h = await login(a.email!);
    const toks = [`p-${tag}-1`, `p-${tag}-2`];
    for (const token of toks)
      await http()
        .post(`${V1}/me/devices`)
        .set('Authorization', h)
        .send({ token, platform: 'android' })
        .expect(200);
    fw.set('firebase', {
      enabled: true,
      project_id: 'bodhira-test',
      service_account: SERVICE_ACCOUNT,
    });
    await notify([a.id]);
    await waitFor(() => fcmCalls.length >= 2);
    expect(fcmCalls).toHaveLength(2);
    const nid = (await db.query.notifications.findFirst({
      where: eq(notifications.notifiable_id, a.id),
    }))!.id;
    expect(fcmCalls[0].url).toBe(
      'https://fcm.googleapis.com/v1/projects/bodhira-test/messages:send',
    );
    expect(fcmCalls[0].auth).toBe('Bearer ya29.fake');
    expect(fcmCalls.map((c) => c.body.message.token as string).sort()).toEqual(
      toks,
    );
    expect(fcmCalls[0].body.message).toMatchObject({
      notification: { title: 'New submission', body: 'x'.repeat(180) },
      data: {
        notification_id: nid,
        type: 'submission.received',
        assignment_id: '7',
        student_id: '9',
        url: 'https://example.test/teacher/assignments/7',
      },
      android: {
        priority: 'HIGH',
        notification: { channel_id: 'default', sound: 'default' },
      },
      apns: { payload: { aps: { sound: 'default' } } },
    });
    expect(fcmCalls[0].body.message.data.note).toBeUndefined();

    // The OAuth assertion is a valid RS256 JWT signed with the key.
    const form = oauthCalls.at(-1)!;
    expect(form.get('grant_type')).toBe(
      'urn:ietf:params:oauth:grant-type:jwt-bearer',
    );
    const [h64, c64, s64] = form.get('assertion')!.split('.');
    const claims = JSON.parse(Buffer.from(c64, 'base64url').toString());
    expect(claims).toMatchObject({
      iss: 'push@bodhira-test.iam.gserviceaccount.com',
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: 'https://oauth2.googleapis.com/token',
    });
    expect(claims.exp - claims.iat).toBe(3600);
    expect(JSON.parse(Buffer.from(h64, 'base64url').toString())).toEqual({
      alg: 'RS256',
      typ: 'JWT',
    });
    expect(
      createVerify('RSA-SHA256')
        .update(`${h64}.${c64}`)
        .verify(publicKey, Buffer.from(s64, 'base64url')),
    ).toBe(true);
  });

  it('deletes a token FCM reports as unregistered', async () => {
    const a = await mkUser();
    const h = await login(a.email!);
    const [dead, live] = [`dead-${tag}`, `live-${tag}`];
    for (const token of [dead, live])
      await http()
        .post(`${V1}/me/devices`)
        .set('Authorization', h)
        .send({ token, platform: 'ios' })
        .expect(200);
    fcmStatus[dead] = {
      status: 404,
      body: {
        error: {
          status: 'NOT_FOUND',
          details: [{ errorCode: 'UNREGISTERED' }],
        },
      },
    };
    fw.set('firebase', {
      enabled: true,
      project_id: 'bodhira-test',
      service_account: SERVICE_ACCOUNT,
    });
    await notify([a.id]);
    await waitFor(() => fcmCalls.length >= 2);
    await new Promise((r) => setTimeout(r, 300)); // let the delete land
    expect((await rows(a.id)).map((r) => r.token)).toEqual([live]);
  });

  it('sends nothing while Firebase is disabled', async () => {
    const a = await mkUser();
    const h = await login(a.email!);
    await http()
      .post(`${V1}/me/devices`)
      .set('Authorization', h)
      .send({ token: `off-${tag}`, platform: 'ios' })
      .expect(200);
    fw.set('firebase', {
      enabled: false,
      project_id: 'bodhira-test',
      service_account: SERVICE_ACCOUNT,
    });
    await notify([a.id]);
    await new Promise((r) => setTimeout(r, 300));
    expect(fcmCalls).toHaveLength(0);
    expect(
      await db.query.notifications.findFirst({
        where: eq(notifications.notifiable_id, a.id),
      }),
    ).toBeDefined();
  });
});
