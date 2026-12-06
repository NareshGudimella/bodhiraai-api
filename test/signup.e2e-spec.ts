process.env.TZ = 'UTC';

import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { and, eq, inArray, like, or } from 'drizzle-orm';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { RateLimiter } from '../src/common/rate-limiter';
import { loadEnv } from '../src/config/env';
import { DB, type Db } from '../src/db/db';
import {
  personal_access_tokens,
  subscriptions,
  syllabi,
  users,
} from '../src/db/schema';
import { MailService, type MailMessage } from '../src/mail/mail.service';
import { stubIntegrations } from './integrations';

loadEnv();

/** not in legacy (2026-12-06): the stepped self sign-up. Its users are deleted afterwards. */
describe('Stepped sign-up (e2e)', () => {
  let app: NestExpressApplication;
  let db: Db;
  let mail: jest.SpyInstance<Promise<void>, [MailMessage]>;
  let integrations: ReturnType<typeof stubIntegrations>;
  let syllabusId: number;
  const tag = Math.random().toString(36).slice(2, 8);
  const http = () => request(app.getHttpServer());
  // Each request from its own address: the per-IP route limits are not what this suite tests.
  let ip = 0;
  const from = () => `10.77.${Math.floor(++ip / 250)}.${(ip % 250) + 1}`;
  const post = (url: string) => http().post(url).set('X-Forwarded-For', from());
  const get = (url: string) => http().get(url).set('X-Forwarded-For', from());
  const email = (k: string) => `su-${tag}-${k}@bodhira.test`;
  const phones: string[] = [];
  const phone = () => {
    const p = `8${Math.floor(Math.random() * 1e9)
      .toString()
      .padStart(9, '0')}`;
    phones.push(p);
    return p;
  };
  const mailedCode = (to: string) => {
    const m = [...mail.mock.calls]
      .reverse()
      .find((c) => c[0].to.address === to);
    return /: (\d{6})$/.exec(m![0].subject)![1];
  };
  const byEmail = (e: string) =>
    db.query.users.findFirst({ where: eq(users.email, e) });
  const STRONG = 'Str0ng!pass';

  /** WhatsApp sends captured; returns the code of the last one. */
  async function withWhatsApp<T>(fn: () => Promise<T>) {
    integrations.set('whatsapp', {
      enabled: true,
      api_key: 'k',
      namespace: 'ns',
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
    try {
      const out = await fn();
      const body = JSON.parse(fetch.mock.calls.at(-1)![1]!.body as string) as {
        messages: {
          msg: {
            richContent: {
              conversation: {
                template: {
                  whatsapp: {
                    components: { parameters: { text: string }[] }[];
                  };
                };
              }[];
            };
          }[];
        };
      };
      const code =
        body.messages.msg[0].richContent.conversation[0].template.whatsapp
          .components[0].parameters[0].text;
      return { out, code };
    } finally {
      fetch.mockRestore();
      integrations.reset('whatsapp');
    }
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
    mail = jest
      .spyOn(app.get(MailService), 'send')
      .mockResolvedValue(undefined);
    integrations = stubIntegrations(app);
    const s = await db.query.syllabi.findFirst({
      where: eq(syllabi.is_active, true),
    });
    syllabusId = Number(s!.id);
  });

  afterAll(async () => {
    if (db) {
      const rows = await db
        .select({ id: users.id })
        .from(users)
        .where(
          or(
            like(users.email, `su-${tag}-%`),
            phones.length ? inArray(users.phone, phones) : undefined,
          ),
        );
      const ids = rows.map((r) => r.id);
      if (ids.length) {
        await db
          .delete(personal_access_tokens)
          .where(inArray(personal_access_tokens.tokenable_id, ids));
        await db
          .delete(subscriptions)
          .where(
            and(
              eq(subscriptions.subscribable_type, 'App\\Models\\User'),
              inArray(subscriptions.subscribable_id, ids),
            ),
          );
        await db.delete(users).where(inArray(users.id, ids));
      }
    }
    await app?.close();
  });

  it('email: every step in order, stored, and resumed after leaving', async () => {
    const addr = email('a');
    const start = await post('/api/v1/auth/signup/start')
      .send({ email: addr })
      .expect(200);
    expect(start.body.data).toMatchObject({
      channel: 'email',
      step: 'verify',
      expires_in: 600,
    });
    expect((await byEmail(addr))!.signup_step).toBe('verify');
    const m = mail.mock.calls
      .map((c) => c[0])
      .find((x) => x.to.address === addr)!;
    expect(m.text).toContain('sign-up screen');

    await post('/api/v1/auth/signup/verify')
      .send({ email: addr, code: '000000' })
      .expect(422);
    const v = await post('/api/v1/auth/signup/verify')
      .send({ email: addr, code: mailedCode(addr), device: 'e2e' })
      .expect(200);
    expect(v.body.data.user.signup_step).toBe('contact');
    const auth = { Authorization: `Bearer ${v.body.data.token}` };

    const show = await get('/api/v1/me/signup').set(auth).expect(200);
    expect(show.body.data).toMatchObject({
      step: 'contact',
      contact_channel: 'phone',
      email_verified: true,
    });
    expect(show.body.data.syllabi.length).toBeGreaterThan(0);

    // Out of order: 409 with the current step.
    const early = await post('/api/v1/me/signup/password')
      .set(auth)
      .send({ password: STRONG, password_confirmation: STRONG })
      .expect(409);
    expect(early.body).toMatchObject({
      code: 'signup_step',
      errors: { step: ['contact'] },
    });

    // Step 3 by WhatsApp.
    const number = phone();
    const { code } = await withWhatsApp(() =>
      post('/api/v1/me/signup/contact')
        .set(auth)
        .send({ phone: `+91 ${number}` })
        .expect(200),
    );
    await post('/api/v1/me/signup/contact/verify')
      .set(auth)
      .send({ code })
      .expect(200);
    const u3 = (await byEmail(addr))!;
    expect(u3.phone).toBe(number);
    expect(u3.phone_verified_at).not.toBeNull();
    expect(u3.signup_step).toBe('password');

    await post('/api/v1/me/signup/password')
      .set(auth)
      .send({ password: 'weak', password_confirmation: 'weak' })
      .expect(422);
    await post('/api/v1/me/signup/password')
      .set(auth)
      .send({ password: STRONG, password_confirmation: STRONG })
      .expect(200);

    // Leaves; signs in by password and lands on the profile step.
    const login = await post('/api/v1/auth/login')
      .send({ identifier: addr, password: STRONG })
      .expect(200);
    expect(login.body.data.user.signup_step).toBe('profile');
    const auth2 = { Authorization: `Bearer ${login.body.data.token}` };

    await post('/api/v1/me/signup/profile')
      .set(auth2)
      .send({ name: 'Asha Rao' })
      .expect(422);
    await post('/api/v1/me/signup/profile')
      .set(auth2)
      .send({ name: 'Asha Rao', syllabus_id: syllabusId })
      .expect(200);
    await post('/api/v1/me/signup/details')
      .set(auth2)
      .send({ dob: '2012-04-05', gender: 'female' })
      .expect(200);
    const done = await post('/api/v1/me/signup/plan')
      .set(auth2)
      .send({})
      .expect(200);
    expect(done.body.data).toMatchObject({
      checkout: null,
      user: { signup_step: null },
    });
    expect(done.body.message).toMatch(/free trial has started/);
    const u = (await byEmail(addr))!;
    expect(u).toMatchObject({
      name: 'Asha Rao',
      gender: 'female',
      signup_step: null,
    });
    expect(Number(u.syllabus_id)).toBe(syllabusId);
    const subs = await db.query.subscriptions.findMany({
      where: eq(subscriptions.subscribable_id, u.id),
    });
    expect(subs).toHaveLength(1);
    // A second tap starts no second trial.
    await post('/api/v1/me/signup/plan').set(auth2).send({}).expect(409);

    // Finished: step 1 with the same email says to sign in.
    const again = await post('/api/v1/auth/signup/start')
      .send({ email: addr })
      .expect(422);
    expect(again.body.code).toBe('already_registered');
  });

  it('email: starting again before the password resumes by code; step 3 can be skipped', async () => {
    const addr = email('b');
    await post('/api/v1/auth/signup/start').send({ email: addr }).expect(200);
    const first = await post('/api/v1/auth/signup/verify')
      .send({ email: addr, code: mailedCode(addr) })
      .expect(200);
    expect(first.body.data.user.signup_step).toBe('contact');
    // Back later: step 1 again sends a new code to the verified email.
    // (the 1-a-minute resend limit is not what this test is about)
    const hit = jest
      .spyOn(app.get(RateLimiter), 'hit')
      .mockResolvedValue(undefined);
    try {
      await post('/api/v1/auth/signup/start').send({ email: addr }).expect(200);
    } finally {
      hit.mockRestore();
    }
    const back = await post('/api/v1/auth/signup/verify')
      .send({ email: addr, code: mailedCode(addr) })
      .expect(200);
    expect(back.body.data.user.signup_step).toBe('contact');
    const auth = { Authorization: `Bearer ${back.body.data.token}` };
    const skip = await post('/api/v1/me/signup/contact/skip')
      .set(auth)
      .expect(200);
    expect(skip.body.data.step).toBe('password');
    await post('/api/v1/me/signup/password')
      .set(auth)
      .send({ password: STRONG, password_confirmation: STRONG })
      .expect(200);
    await post('/api/v1/me/signup/profile')
      .set(auth)
      .send({ name: 'Ravi', syllabus_id: syllabusId })
      .expect(200);
    // Step 6 skipped with an empty body.
    const d = await post('/api/v1/me/signup/details')
      .set(auth)
      .send({})
      .expect(200);
    expect(d.body.data.step).toBe('plan');
  });

  it('phone: starts on WhatsApp, then an email in step 3', async () => {
    const number = phone();
    const { out, code } = await withWhatsApp(() =>
      post('/api/v1/auth/signup/start').send({ phone: number }).expect(200),
    );
    expect(out.body.data).toMatchObject({
      channel: 'whatsapp',
      step: 'verify',
    });
    const v = await post('/api/v1/auth/signup/verify')
      .send({ phone: number, code })
      .expect(200);
    const auth = { Authorization: `Bearer ${v.body.data.token}` };
    const show = await get('/api/v1/me/signup').set(auth).expect(200);
    expect(show.body.data.contact_channel).toBe('email');
    const addr = email('c');
    await post('/api/v1/me/signup/contact')
      .set(auth)
      .send({ email: addr })
      .expect(200);
    await post('/api/v1/me/signup/contact/verify')
      .set(auth)
      .send({ code: mailedCode(addr) })
      .expect(200);
    const u = (await byEmail(addr))!;
    expect(u.phone).toBe(number);
    expect(u.email_verified_at).not.toBeNull();
    expect(u.signup_step).toBe('password');
  });

  it('validates step 1 and refuses a contact another account holds', async () => {
    const r = await post('/api/v1/auth/signup/start').send({}).expect(422);
    expect(Object.keys(r.body.errors)).toEqual(
      expect.arrayContaining(['email', 'phone']),
    );
    await post('/api/v1/auth/signup/start')
      .send({ phone: '12345' })
      .expect(422);
    await post('/api/v1/auth/signup/start').send({ email: 'nope' }).expect(422);
    await post('/api/v1/auth/signup/verify')
      .send({ email: email('nobody'), code: '123456' })
      .expect(422);
    await get('/api/v1/me/signup').expect(401);
  });
});
