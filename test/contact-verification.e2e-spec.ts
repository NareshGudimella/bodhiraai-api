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
  personal_access_tokens,
  schools,
  users,
  verification_codes,
} from '../src/db/schema';
import { MailService, type MailMessage } from '../src/mail/mail.service';
import { stubIntegrations } from './integrations';

loadEnv();

/** not in legacy (2026-12-06): email and phone verification. Its own school and users, all deleted afterwards. */
describe('Contact verification (e2e)', () => {
  let app: NestExpressApplication;
  let db: Db;
  let mail: jest.SpyInstance<Promise<void>, [MailMessage]>;
  let integrations: ReturnType<typeof stubIntegrations>;
  let schoolId: bigint;
  const tag = Math.random().toString(36).slice(2, 8);
  const http = () => request(app.getHttpServer());
  const ids: bigint[] = [];
  const phone = () =>
    `9${Math.floor(Math.random() * 1e9)
      .toString()
      .padStart(9, '0')}`;

  /** A user of the test school and a token for it. */
  async function mk(
    k: string,
    extra: Partial<typeof users.$inferInsert> = {},
    role = 'student',
  ) {
    const now = new Date();
    const [u] = await db
      .insert(users)
      .values({
        name: `Verify ${k}`,
        email: `ver-${tag}-${k}@bodhira.test`,
        phone: phone(),
        password: 'x',
        role,
        status: 'active',
        school_id: schoolId,
        created_at: now,
        updated_at: now,
        ...extra,
      })
      .returning();
    ids.push(u.id);
    const token = await app.get(TokenService).issue(u, 'e2e', [`role:${role}`]);
    return { id: u.id, auth: { Authorization: `Bearer ${token}` } };
  }
  const row = (id: bigint) =>
    db.query.users.findFirst({ where: eq(users.id, id) });
  /** The code from the last email to this user. */
  const mailedCode = (to: string) => {
    const m = [...mail.mock.calls]
      .reverse()
      .find((c) => c[0].to.address === to);
    return /: (\d{6})$/.exec(m![0].subject)![1];
  };
  const waConfig = { enabled: true, api_key: 'k', namespace: 'ns' };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = configureApp(
      moduleRef.createNestApplication<NestExpressApplication>(),
    );
    await app.init();
    db = app.get<Db>(DB);
    mail = jest
      .spyOn(app.get(MailService), 'send')
      .mockResolvedValue(undefined);
    integrations = stubIntegrations(app);
    const now = new Date();
    const [s] = await db
      .insert(schools)
      .values({
        name: `Verify ${tag}`,
        slug: `verify-${tag}`,
        code: `VF${tag.toUpperCase()}`,
        created_at: now,
        updated_at: now,
      })
      .returning();
    schoolId = s.id;
  });

  afterAll(async () => {
    if (db && schoolId) {
      if (ids.length)
        await db
          .delete(personal_access_tokens)
          .where(inArray(personal_access_tokens.tokenable_id, ids));
      await db.delete(users).where(eq(users.school_id, schoolId)); // codes cascade
      await db.delete(schools).where(eq(schools.id, schoolId));
    }
    await app?.close();
  });

  it('requires a token', async () => {
    await http().post('/api/v1/me/verify/email/send').expect(401);
  });

  it('email: sends a code, rejects a wrong one, verifies with the right one', async () => {
    const u = await mk('email');
    const addr = `ver-${tag}-email@bodhira.test`;
    const sent = await http()
      .post('/api/v1/me/verify/email/send')
      .set(u.auth)
      .expect(200);
    expect(sent.body).toMatchObject({
      success: true,
      message: 'Verification code sent.',
      data: { sent_to: 've***@bodhira.test', expires_in: 600 },
    });
    const m = mail.mock.calls
      .map((c) => c[0])
      .find((x) => x.to.address === addr)!;
    expect(m.subject).toMatch(/^Your Bodhira\.ai verification code: \d{6}$/);
    expect(m.text).toContain('This code is valid for 10 minutes.');
    const code = mailedCode(addr);
    expect(m.text).toContain(`\n${code}\n`);

    const wrong = await http()
      .post('/api/v1/me/verify/email')
      .set(u.auth)
      .send({ code: code === '000000' ? '111111' : '000000' })
      .expect(422);
    expect(wrong.body.code).toBe('code_invalid');
    expect(wrong.body.errors).toEqual({ code: ['The code is incorrect.'] });
    expect((await row(u.id))!.email_verified_at).toBeNull();

    const done = await http()
      .post('/api/v1/me/verify/email')
      .set(u.auth)
      .send({ code })
      .expect(200);
    expect(done.body.message).toBe('Email verified.');
    expect(done.body.data.user).toMatchObject({
      id: Number(u.id),
      email_verified: true,
    });
    expect((await row(u.id))!.email_verified_at).not.toBeNull();
    // used up, and no second send for a verified address
    await http()
      .post('/api/v1/me/verify/email')
      .set(u.auth)
      .send({ code })
      .expect(422)
      .expect((r) => expect(r.body.code).toBe('code_expired'));
    const again = await http()
      .post('/api/v1/me/verify/email/send')
      .set(u.auth)
      .expect(422);
    expect(again.body).toMatchObject({
      code: 'already_verified',
      message: 'Your email is already verified.',
    });
  });

  it('email: 422 without an email address', async () => {
    const u = await mk('noemail', { email: null });
    const res = await http()
      .post('/api/v1/me/verify/email/send')
      .set(u.auth)
      .expect(422);
    expect(res.body.errors).toEqual({
      email: ['Add an email address to your profile first.'],
    });
  });

  it('confirm validates the code, and without a pending code it is expired', async () => {
    const u = await mk('validate');
    for (const code of [undefined, 'abc', '12345', '1234567'])
      await http()
        .post('/api/v1/me/verify/email')
        .set(u.auth)
        .send({ code })
        .expect(422)
        .expect((r) => expect(r.body.errors.code).toHaveLength(1));
    const none = await http()
      .post('/api/v1/me/verify/email')
      .set(u.auth)
      .send({ code: '123456' })
      .expect(422);
    expect(none.body).toMatchObject({
      code: 'code_expired',
      errors: { code: ['The code has expired. Request a new one.'] },
    });
  });

  it('email: five wrong attempts delete the code', async () => {
    const u = await mk('attempts');
    const addr = `ver-${tag}-attempts@bodhira.test`;
    await http().post('/api/v1/me/verify/email/send').set(u.auth).expect(200);
    const code = mailedCode(addr);
    const bad = code === '000000' ? '111111' : '000000';
    const codes: string[] = [];
    for (let i = 0; i < 5; i++) {
      const r = await http()
        .post('/api/v1/me/verify/email')
        .set(u.auth)
        .send({ code: bad });
      codes.push(r.body.code);
    }
    expect(codes).toEqual([
      'code_invalid',
      'code_invalid',
      'code_invalid',
      'code_invalid',
      'code_expired',
    ]);
    // even the right code no longer works
    await http()
      .post('/api/v1/me/verify/email')
      .set(u.auth)
      .send({ code })
      .expect(422)
      .expect((r) => expect(r.body.code).toBe('code_expired'));
    expect(
      await db.query.verification_codes.findFirst({
        where: eq(verification_codes.user_id, u.id),
      }),
    ).toBeUndefined();
  });

  it('email: an expired code, or one for an address since changed, is expired', async () => {
    const u = await mk('expiry');
    const addr = `ver-${tag}-expiry@bodhira.test`;
    const where = and(
      eq(verification_codes.user_id, u.id),
      eq(verification_codes.channel, 'email'),
    );
    await http().post('/api/v1/me/verify/email/send').set(u.auth).expect(200);
    await db
      .update(verification_codes)
      .set({ expires_at: new Date(Date.now() - 1000) })
      .where(where);
    await http()
      .post('/api/v1/me/verify/email')
      .set(u.auth)
      .send({ code: mailedCode(addr) })
      .expect(422)
      .expect((r) => expect(r.body.code).toBe('code_expired'));

    const w = await mk('target');
    await http().post('/api/v1/me/verify/email/send').set(w.auth).expect(200);
    const code = mailedCode(`ver-${tag}-target@bodhira.test`);
    await db
      .update(users)
      .set({ email: `ver-${tag}-target2@bodhira.test` })
      .where(eq(users.id, w.id));
    await http()
      .post('/api/v1/me/verify/email')
      .set(w.auth)
      .send({ code })
      .expect(422)
      .expect((r) => expect(r.body.code).toBe('code_expired'));
    expect((await row(w.id))!.email_verified_at).toBeNull();
  });

  it('email: a second send within a minute is 429', async () => {
    const u = await mk('limit');
    await http().post('/api/v1/me/verify/email/send').set(u.auth).expect(200);
    await http().post('/api/v1/me/verify/email/send').set(u.auth).expect(429);
  });

  it('email: a failed send leaves no usable code', async () => {
    const u = await mk('mailfail');
    mail.mockRejectedValueOnce(new Error('smtp down'));
    const res = await http()
      .post('/api/v1/me/verify/email/send')
      .set(u.auth)
      .expect(502);
    expect(res.body.code).toBe('send_failed');
    expect(
      await db.query.verification_codes.findFirst({
        where: eq(verification_codes.user_id, u.id),
      }),
    ).toBeUndefined();
  });

  it('phone: 503 while WhatsApp is off or has no verify template, before any limit is counted', async () => {
    const u = await mk('off');
    const send = () => http().post('/api/v1/me/verify/phone/send').set(u.auth);
    for (const cfg of [{}, { ...waConfig, verify_template: null }]) {
      integrations.set('whatsapp', cfg);
      for (let i = 0; i < 3; i++) {
        const res = await send().expect(503);
        expect(res.body).toMatchObject({
          code: 'whatsapp_unavailable',
          message: 'Phone verification is not available right now.',
        });
      }
    }
    integrations.reset('whatsapp');
  });

  it('phone: 422 without a phone number', async () => {
    const u = await mk('nophone', { phone: null });
    integrations.set('whatsapp', { ...waConfig, verify_template: 'verify' });
    const res = await http()
      .post('/api/v1/me/verify/phone/send')
      .set(u.auth)
      .expect(422);
    integrations.reset('whatsapp');
    expect(res.body.errors).toEqual({
      phone: ['Add a phone number to your profile first.'],
    });
  });

  it('phone: sends the code as a WhatsApp authentication template, then verifies', async () => {
    const number = phone();
    const u = await mk('phone', { phone: number });
    integrations.set('whatsapp', {
      ...waConfig,
      sender: '+91 91334 56737',
      verify_template: 'verify_code',
    });
    const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          errorCode: 0,
          messages: [{ status: 'Accepted', reference: 'r1' }],
        }),
        { status: 200 },
      ),
    );
    let res;
    let calls: unknown[][];
    try {
      res = await http()
        .post('/api/v1/me/verify/phone/send')
        .set(u.auth)
        .expect(200);
      calls = [...fetch.mock.calls];
    } finally {
      fetch.mockRestore();
      integrations.reset('whatsapp');
    }
    expect(res.body).toMatchObject({
      message: 'Verification code sent on WhatsApp.',
      data: {
        sent_to: `******${number.slice(-4)}`,
        expires_in: 600,
        channel: 'whatsapp',
      },
    });
    const msg = JSON.parse((calls[0][1] as RequestInit).body as string).messages
      .msg[0];
    expect(msg.to).toEqual([{ number: `0091${number}` }]);
    const tpl = msg.richContent.conversation[0].template.whatsapp;
    expect(tpl.element_name).toBe('verify_code');
    const code = tpl.components[0].parameters[0].text as string;
    expect(code).toMatch(/^\d{6}$/);
    expect(tpl.components).toEqual([
      { type: 'body', parameters: [{ type: 'text', text: code }] },
      {
        type: 'button',
        sub_type: 'url',
        index: 0,
        parameters: [{ type: 'text', text: code }],
      },
    ]);

    const done = await http()
      .post('/api/v1/me/verify/phone')
      .set(u.auth)
      .send({ code })
      .expect(200);
    expect(done.body.message).toBe('Phone number verified.');
    expect(done.body.data.user.phone_verified).toBe(true);
    expect((await row(u.id))!.phone_verified_at).not.toBeNull();
    const again = await http()
      .post('/api/v1/me/verify/phone/send')
      .set(u.auth)
      .expect(422);
    expect(again.body).toMatchObject({
      code: 'already_verified',
      message: 'Your phone number is already verified.',
    });
  });

  it('phone: a failed WhatsApp send is 502 and leaves no code', async () => {
    const u = await mk('wafail');
    integrations.set('whatsapp', { ...waConfig, verify_template: 'verify' });
    const fetch = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 500 }));
    let res;
    try {
      res = await http().post('/api/v1/me/verify/phone/send').set(u.auth);
    } finally {
      fetch.mockRestore();
      integrations.reset('whatsapp');
    }
    expect(res.status).toBe(502);
    expect(
      await db.query.verification_codes.findFirst({
        where: eq(verification_codes.user_id, u.id),
      }),
    ).toBeUndefined();
  });

  it('changing the phone in the profile clears phone_verified; the same value keeps it', async () => {
    const now = new Date();
    const number = phone();
    const u = await mk('profile', {
      phone: number,
      phone_verified_at: now,
      email_verified_at: now,
    });
    await http()
      .post('/api/v1/me/profile')
      .set(u.auth)
      .send({ name: 'Verify profile', phone: number })
      .expect(200);
    let r = (await row(u.id))!;
    expect([!!r.phone_verified_at, !!r.email_verified_at]).toEqual([
      true,
      true,
    ]);
    await http()
      .post('/api/v1/me/profile')
      .set(u.auth)
      .send({ name: 'Verify profile', phone: phone() })
      .expect(200)
      .expect((res) => expect(res.body.data.phone_verified).toBe(false));
    r = (await row(u.id))!;
    expect([!!r.phone_verified_at, !!r.email_verified_at]).toEqual([
      false,
      true,
    ]);
  });

  it('an admin changing a user email clears email_verified; the same email keeps it', async () => {
    const now = new Date();
    const admin = await mk('admin', {}, 'admin');
    const s = await mk('edited', {
      email_verified_at: now,
      phone_verified_at: now,
    });
    const email = `ver-${tag}-edited@bodhira.test`;
    const edit = (body: object) =>
      http()
        .patch(`/api/v1/admin/users/${s.id}`)
        .set(admin.auth)
        .send({ name: 'Edited', role: 'student', ...body });
    await edit({ email: email.toUpperCase() }).expect(200);
    let r = (await row(s.id))!;
    expect([!!r.email_verified_at, !!r.phone_verified_at]).toEqual([
      true,
      true,
    ]);
    await edit({ email: `ver-${tag}-edited2@bodhira.test` }).expect(200);
    r = (await row(s.id))!;
    expect([!!r.email_verified_at, !!r.phone_verified_at]).toEqual([
      false,
      true,
    ]);
  });
});
