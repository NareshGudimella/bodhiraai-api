process.env.TZ = 'UTC';

import { createHmac, randomBytes } from 'node:crypto';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { and, eq, gt, inArray, like, or } from 'drizzle-orm';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { hashPassword } from '../src/auth/password';
import { TokenService } from '../src/auth/token.service';
import { SettingsService } from '../src/cms/settings.service';
import { loadEnv } from '../src/config/env';
import { DB, type Db } from '../src/db/db';
import {
  audit_logs,
  contact_messages,
  demo_requests,
  email_reminders,
  login_events,
  newsletter_subscribers,
  payments,
  password_reset_tokens,
  personal_access_tokens,
  schools,
  student_enquiries,
  subscriptions,
  users,
} from '../src/db/schema';
import type { schools as School } from '../src/db/types';
import { MailService, type MailMessage } from '../src/mail/mail.service';
import { istDate, PlanReminders } from '../src/mail/plan-reminders';
import { IndividualPayments } from '../src/billing/individual-payments';
import { stubIntegrations } from './integrations';

loadEnv();

const tag = randomBytes(3).toString('hex');
const PW = 'Str0ng!Passw0rd';
const NEW = 'N3w!Passw0rd#x';

/** not in legacy (2026-12-06): the transactional emails legacy never sent, and the `emails.*` switches. */
jest.setTimeout(60_000);

describe('Transactional emails (e2e)', () => {
  let app: NestExpressApplication;
  let db: Db;
  let mail: jest.SpyInstance<Promise<void>, [MailMessage]>;
  let tokens: TokenService;
  let school: School;
  let maxReminder = 0n;
  const ids: Record<string, bigint> = {};
  const t: Record<string, string> = {};
  /** Settings seen by the mailer (the shared database is never written). */
  let cfg: Record<string, unknown> = {};
  const http = () => request(app.getHttpServer());
  const as = (who: string) => ({ Authorization: `Bearer ${t[who]}` });
  const email = (k: string) => `tem-${tag}-${k}@bodhira.test`;
  const stamps = { created_at: new Date(), updated_at: new Date() };
  const mails = (to: string) =>
    mail.mock.calls.map((c) => c[0]).filter((m) => m.to.address === to);
  /** The emails go out in the background. */
  const mailTo = async (to: string, n = 1) => {
    for (let i = 0; i < 100 && mails(to).length < n; i++)
      await new Promise((r) => setTimeout(r, 20));
    return mails(to);
  };
  const quiet = async (to: string) => {
    await new Promise((r) => setTimeout(r, 300));
    return mails(to);
  };

  async function mk(
    who: string,
    role: string,
    schoolId: bigint | null,
    extra: Partial<typeof users.$inferInsert> = {},
  ) {
    const [u] = await db
      .insert(users)
      .values({
        name: `Tem ${who} Person`,
        email: email(who),
        password: await hashPassword(PW),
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
    mail = jest
      .spyOn(app.get(MailService), 'send')
      .mockResolvedValue(undefined);
    jest
      .spyOn(app.get(SettingsService), 'get')
      .mockImplementation((k: string) => Promise.resolve(cfg[k] ?? null));
    const last = await db.query.email_reminders.findFirst({
      orderBy: (r, { desc }) => [desc(r.id)],
    });
    maxReminder = last?.id ?? 0n;
    [school] = await db
      .insert(schools)
      .values({
        name: `Tem School ${tag}`,
        slug: `tem-${tag}`,
        code: `TEM${tag.toUpperCase()}`,
        max_students: 100,
        plan: 'basic',
        ...stamps,
      })
      .returning();
    await mk('super', 'super_admin', null);
    await mk('admin', 'admin', school.id);
    await mk('teacher', 'teacher', school.id);
  });

  beforeEach(() => {
    mail.mockClear();
    cfg = { 'contact.email': `desk-${tag}@bodhira.test` };
  });

  afterAll(async () => {
    if (db) {
      const mine = await db
        .select({ id: users.id })
        .from(users)
        .where(like(users.email, `tem-${tag}-%`));
      const uids = mine.map((r) => r.id);
      if (uids.length) {
        await db.delete(audit_logs).where(inArray(audit_logs.user_id, uids));
        await db
          .delete(login_events)
          .where(inArray(login_events.user_id, uids));
        await db
          .delete(subscriptions)
          .where(inArray(subscriptions.subscribable_id, uids));
        await db
          .delete(personal_access_tokens)
          .where(inArray(personal_access_tokens.tokenable_id, uids));
        await db.delete(users).where(inArray(users.id, uids));
      }
      await db
        .delete(password_reset_tokens)
        .where(like(password_reset_tokens.email, `tem-${tag}-%`));
      await db
        .delete(contact_messages)
        .where(like(contact_messages.email, `tem-${tag}-%`));
      await db
        .delete(student_enquiries)
        .where(like(student_enquiries.email, `tem-${tag}-%`));
      await db
        .delete(demo_requests)
        .where(like(demo_requests.email, `tem-${tag}-%`));
      await db
        .delete(newsletter_subscribers)
        .where(like(newsletter_subscribers.email, `tem-${tag}-%`));
      await db
        .delete(email_reminders)
        .where(gt(email_reminders.id, maxReminder));
      if (school) await db.delete(schools).where(eq(schools.id, school.id));
    }
    await app?.close();
  });

  describe('E1 welcome', () => {
    const signUp = (k: string) =>
      http()
        .post('/api/v1/auth/register')
        .send({
          name: 'Asha Rao',
          email: email(k),
          password: PW,
          password_confirmation: PW,
          role: 'student',
        });

    it('sends after sign-up, with no password in it', async () => {
      expect((await signUp('w1')).status).toBe(201);
      const [m] = await mailTo(email('w1'));
      expect(m.subject).toBe('Welcome to Bodhira.ai, Asha');
      expect(m.text).toContain('/login');
      expect(m.text).toContain('/get-app');
      expect(m.text).toContain('Team Bodhira.ai');
      expect(m.text).not.toContain(PW);
    });

    it('is silent when switched off', async () => {
      cfg['emails.welcome'] = false;
      expect((await signUp('w2')).status).toBe(201);
      expect(await quiet(email('w2'))).toHaveLength(0);
    });
  });

  describe('E2 password changed', () => {
    it('after /me/password, with the device', async () => {
      await mk('p1', 'student', school.id);
      const res = await http()
        .post('/api/v1/me/password')
        .set(as('p1'))
        .set(
          'User-Agent',
          'Mozilla/5.0 (Windows NT 10.0) Chrome/120.0 Safari/537',
        )
        .send({
          current_password: PW,
          password: NEW,
          password_confirmation: NEW,
        });
      expect(res.status).toBe(200);
      const [m] = await mailTo(email('p1'));
      expect(m.subject).toBe('Your Bodhira.ai password was changed');
      expect(m.text).toContain('Chrome on Windows');
      expect(m.text).toContain('IST');
      expect(m.text).toContain('/forgot-password');
      expect(m.text).not.toContain(NEW);
    });

    it('after the emailed reset link, and off when switched off', async () => {
      await mk('p2', 'student', school.id);
      const token = randomBytes(32).toString('hex');
      await db.insert(password_reset_tokens).values({
        email: email('p2'),
        token: await hashPassword(token),
        created_at: new Date(),
      });
      const reset = () =>
        http()
          .post('/api/v1/auth/password/reset')
          .send({
            token,
            email: email('p2'),
            password: NEW,
            password_confirmation: NEW,
          });
      cfg['emails.password_changed'] = false;
      expect((await reset()).status).toBe(200);
      expect(await quiet(email('p2'))).toHaveLength(0);
      cfg = {};
      await db.insert(password_reset_tokens).values({
        email: email('p2'),
        token: await hashPassword(token),
        created_at: new Date(),
      });
      expect((await reset()).status).toBe(200);
      expect((await mailTo(email('p2'))).map((m) => m.subject)).toEqual([
        'Your Bodhira.ai password was changed',
      ]);
    });

    it('not when staff set the password (the account email covers creation)', async () => {
      await mk('p3', 'student', school.id);
      const res = await http()
        .patch(`/api/v1/admin/users/${ids.p3}`)
        .set(as('admin'))
        .send({
          name: 'Tem p3 Person',
          email: email('p3'),
          role: 'student',
          password: NEW,
        });
      expect(res.status).toBe(200);
      expect(await quiet(email('p3'))).toHaveLength(0);
    });
  });

  describe('E3 account created by someone else', () => {
    const create = (extra: object) =>
      http()
        .post('/api/v1/admin/users')
        .set(as('admin'))
        .send({ role: 'student', name: 'Ravi K', grade: '9', ...extra });

    it('admin create with a password: who, sign-in, never the password', async () => {
      const res = await create({
        email: email('c1'),
        password: NEW,
        password_confirmation: NEW,
      });
      expect(res.status).toBe(201);
      const [m] = await mailTo(email('c1'));
      expect(m.subject).toBe('Your Bodhira.ai account is ready');
      expect(m.text).toContain(`Tem School ${tag}`);
      expect(m.text).toContain(email('c1'));
      expect(m.text).toContain('temporary password');
      expect(m.text).not.toContain(NEW);
    });

    it('not for the invite path, not when switched off, not without an email', async () => {
      const inv = await create({ email: email('c2'), invite: true });
      expect(inv.status).toBe(201);
      expect(
        (await quiet(email('c2'))).filter(
          (m) => m.subject === 'Your Bodhira.ai account is ready',
        ),
      ).toHaveLength(0);
      cfg['emails.account_created'] = false;
      await create({
        email: email('c3'),
        password: NEW,
        password_confirmation: NEW,
      });
      expect(await quiet(email('c3'))).toHaveLength(0);
      cfg = {};
      mail.mockClear();
      const none = await create({
        password: NEW,
        password_confirmation: NEW,
      });
      expect(none.status).toBe(201);
      await quiet('x');
      expect(mail).not.toHaveBeenCalled();
    });

    it('super creating a School Admin', async () => {
      const res = await http()
        .post(`/api/v1/super/schools/${school.id}/admins`)
        .set(as('super'))
        .send({
          name: 'Head Teacher',
          email: email('c4'),
          password: NEW,
          password_confirmation: NEW,
        });
      expect(res.status).toBe(201);
      const [m] = await mailTo(email('c4'));
      expect(m.subject).toBe('Your Bodhira.ai account is ready');
      expect(m.text).not.toContain(NEW);
    });
  });

  describe('E4 leads', () => {
    const team = () => `desk-${tag}@bodhira.test`;

    it('contact: team notice and visitor receipt', async () => {
      const res = await http()
        .post('/api/v1/leads/contact')
        .send({
          name: 'Meera <b>S</b>',
          email: email('l1'),
          subject: 'Hello',
          message: 'Need info',
        });
      expect(res.status).toBe(201);
      const [rcpt] = await mailTo(email('l1'));
      expect(rcpt.subject).toBe('We received your message');
      const [notice] = await mailTo(team());
      expect(notice.subject).toBe('New contact message from Meera <b>S</b>');
      expect(notice.text).toContain('message: Need info');
      expect(notice.text).toContain('/app/website/contacts');
    });

    it('team_address wins; no address at all: visitor only; switches', async () => {
      cfg['emails.team_address'] = `ops-${tag}@bodhira.test`;
      await http()
        .post('/api/v1/leads/contact')
        .send({ name: 'A', email: email('l2'), message: 'x' });
      expect(await mailTo(`ops-${tag}@bodhira.test`)).toHaveLength(1);
      expect(await quiet(team())).toHaveLength(0);

      cfg = {};
      mail.mockClear();
      await http()
        .post('/api/v1/leads/contact')
        .send({ name: 'A', email: email('l3'), message: 'x' });
      expect(await mailTo(email('l3'))).toHaveLength(1);
      expect(mail).toHaveBeenCalledTimes(1);

      cfg = {
        'contact.email': team(),
        'emails.lead_notify': false,
        'emails.lead_confirm': false,
      };
      mail.mockClear();
      await http()
        .post('/api/v1/leads/contact')
        .send({ name: 'A', email: email('l4'), message: 'x' });
      await quiet('x');
      expect(mail).not.toHaveBeenCalled();
    });

    it('enquiry and demo', async () => {
      await http()
        .post('/api/v1/leads/enquiry')
        .send({
          name: 'Parent',
          email: email('l5'),
          phone: '9876543210',
        });
      expect((await mailTo(email('l5')))[0].subject).toBe(
        'We received your enquiry',
      );
      expect((await mailTo(team()))[0].subject).toBe('New enquiry from Parent');
      mail.mockClear();
      await http()
        .post('/api/v1/leads/demo')
        .send({
          type: 'student',
          name: 'Kid',
          email: email('l6'),
          phone: '9876543210',
          grade: '8',
        });
      const [d] = await mailTo(email('l6'));
      expect(d.subject).toBe('We received your demo request');
      expect(d.text).toContain('contact you to schedule');
      expect((await mailTo(team()))[0].subject).toBe(
        'New demo request from Kid',
      );
    });

    it('newsletter: welcome once, not on a repeat sign-up', async () => {
      const sub = () =>
        http()
          .post('/api/v1/leads/newsletter')
          .send({ email: email('l7') });
      expect((await sub()).status).toBe(201);
      const [m] = await mailTo(email('l7'));
      expect(m.subject).toBe("You're subscribed to Bodhira.ai updates");
      expect(m.text).toContain('unsubscribe');
      await sub();
      expect(await quiet(email('l7'))).toHaveLength(1);
    });
  });

  describe('E5 plan expiry reminders', () => {
    const reminders = () => app.get(PlanReminders);
    const stub = (who: string) =>
      mk(who, 'student', school.id, { name: `Tem ${who}` });

    it('7 and 1 days ahead, once each; off switch; free and expired skipped', async () => {
      const s7 = await stub('r7');
      const s1 = await stub('r1');
      const sFar = await stub('rfar');
      const sub = (u: bigint, end: string, status = 'active') =>
        db.insert(subscriptions).values({
          subscribable_type: 'App\\Models\\User',
          subscribable_id: u,
          plan: 'individual_basic',
          status,
          current_period_end: new Date(`${end}T00:00:00Z`),
          ...stamps,
        });
      await sub(s7.id, istDate(7));
      await sub(s1.id, istDate(1));
      await sub(sFar.id, istDate(20));
      await db
        .update(schools)
        .set({ plan_expires_at: new Date(`${istDate(7)}T00:00:00Z`) })
        .where(eq(schools.id, school.id));

      cfg['emails.plan_reminders'] = false;
      expect(await reminders().run()).toBe(0);
      expect(mail).not.toHaveBeenCalled();

      cfg = {};
      await reminders().run();
      const m7 = mails(email('r7'));
      expect(m7).toHaveLength(1);
      expect(m7[0].subject).toMatch(/^Your Bodhira\.ai plan ends on /);
      expect(m7[0].text).toContain('in 7 days');
      expect(m7[0].text).toContain('/app/plan');
      expect(mails(email('r1'))[0].text).toContain('tomorrow');
      expect(mails(email('rfar'))).toHaveLength(0);
      // the school's admin
      const a = mails(email('admin'));
      expect(a).toHaveLength(1);
      expect(a[0].text).toContain('/app/billing');

      mail.mockClear();
      await reminders().run(); // idempotent
      expect(mail).not.toHaveBeenCalled();

      // an expired (past) plan and a free school get nothing
      await db
        .update(subscriptions)
        .set({ current_period_end: new Date(`${istDate(-1)}T00:00:00Z`) })
        .where(
          and(
            eq(subscriptions.subscribable_id, s7.id),
            or(eq(subscriptions.status, 'active')),
          ),
        );
      await db
        .update(schools)
        .set({
          plan: 'free',
          plan_expires_at: new Date(`${istDate(1)}T00:00:00Z`),
        })
        .where(eq(schools.id, school.id));
      await reminders().run();
      // the free school gets nothing; the student whose plan ended yesterday gets the "ended" mail
      expect(mails(email('admin'))).toHaveLength(0);
      const ended = mails(email('r7'));
      expect(ended).toHaveLength(1);
      expect(ended[0].subject).toBe('Your Bodhira.ai plan has ended');
      expect(ended[0].text).toContain('ended on');
      expect(ended[0].text).toContain('/app/plan');
      expect(mail).toHaveBeenCalledTimes(1);
      mail.mockClear();
      await reminders().run(); // once
      expect(mail).not.toHaveBeenCalled();
    });

    it('plan ended: a school the day it ends, once; not when older than 2 days; off switch', async () => {
      const end = (d: number) => ({
        plan: 'basic',
        plan_expires_at: new Date(`${istDate(d)}T00:00:00Z`),
      });
      const setSchool = (v: object) =>
        db.update(schools).set(v).where(eq(schools.id, school.id));
      await setSchool(end(-5));
      await reminders().run();
      expect(mails(email('admin'))).toHaveLength(0);

      await setSchool(end(0));
      cfg['emails.plan_reminders'] = false;
      await reminders().run();
      expect(mail).not.toHaveBeenCalled();

      cfg = {};
      await reminders().run();
      const a = mails(email('admin'));
      expect(a).toHaveLength(1);
      expect(a[0].subject).toBe('Your Bodhira.ai plan has ended');
      expect(a[0].text).toContain('/app/billing');
      mail.mockClear();
      await reminders().run();
      expect(mail).not.toHaveBeenCalled();
    });
  });

  describe('E6 payment failed, E7 plan activated without payment', () => {
    const KEY = 'tem-hook-secret';
    let maxPayment = 0n;
    let n = 0;
    const hook = (order: string, reason?: string) => {
      const raw = JSON.stringify({
        event: 'payment.failed',
        payload: {
          payment: {
            entity: {
              id: `pay_${tag}${n++}`,
              order_id: order,
              ...(reason && { error_description: reason }),
            },
          },
        },
      });
      return http()
        .post('/webhooks/razorpay')
        .set('Content-Type', 'application/json')
        .set(
          'X-Razorpay-Signature',
          createHmac('sha256', KEY).update(raw).digest('hex'),
        )
        .send(raw)
        .expect(200);
    };
    const pay = (order: string, school_id: bigint | null, status = 'pending') =>
      db.insert(payments).values({
        gateway: 'razorpay',
        gateway_order_id: order,
        kind: school_id ? 'school' : 'individual',
        school_id,
        user_id: school_id ? null : ids.payer,
        plan: school_id ? 'basic' : 'individual_basic',
        amount_paise: 118000n,
        status,
        ...stamps,
      });

    beforeAll(async () => {
      const last = await db.query.payments.findFirst({
        orderBy: (r, { desc }) => [desc(r.id)],
      });
      maxPayment = last?.id ?? 0n;
      stubIntegrations(app).set('payments', {
        gateway: 'razorpay',
        razorpay_key_id: 'rzp_test_e2e',
        razorpay_key_secret: 'k',
        razorpay_webhook_secret: KEY,
      });
      await mk('payer', 'student', null, { name: 'Tem Payer' });
    });

    afterAll(async () => {
      await db.delete(payments).where(gt(payments.id, maxPayment));
    });

    it('school: the admins hear once, with plan, amount, reason and the retry link', async () => {
      await pay(`order_${tag}s`, school.id);
      await hook(`order_${tag}s`, 'Card declined by the bank');
      const [m] = await mailTo(email('admin'));
      expect(m.subject).toBe("Your Bodhira.ai payment didn't go through");
      expect(m.text).toContain('₹1,180.00');
      expect(m.text).toContain('Reason: Card declined by the bank');
      expect(m.text).toContain('No money was taken');
      expect(m.text).toContain('5–7 working days');
      expect(m.text).toContain('/app/billing');
      expect(mails(email('teacher'))).toHaveLength(0);
      await hook(`order_${tag}s`, 'Card declined by the bank'); // replay
      expect(await quiet(email('admin'))).toHaveLength(1);
    });

    it('student: webhook once; the checkout path once; never when paid or switched off', async () => {
      await pay(`order_${tag}i`, null);
      await hook(`order_${tag}i`);
      const [m] = await mailTo(email('payer'));
      expect(m.text).toContain('/app/plan');
      expect(m.text).toContain('Reason: Payment failed at the gateway');
      await hook(`order_${tag}i`);
      expect(await quiet(email('payer'))).toHaveLength(1);

      mail.mockClear();
      const individual = app.get(IndividualPayments);
      await pay(`order_${tag}j`, null);
      await individual.fail(`order_${tag}j`, 'Signature mismatch');
      expect((await mailTo(email('payer')))[0].text).toContain(
        'Reason: Signature mismatch',
      );
      await individual.fail(`order_${tag}j`, 'Signature mismatch');
      expect(await quiet(email('payer'))).toHaveLength(1);

      mail.mockClear();
      await pay(`order_${tag}k`, null, 'paid');
      await hook(`order_${tag}k`);
      await individual.fail(`order_${tag}k`, 'late');
      expect(await quiet(email('payer'))).toHaveLength(0);

      await pay(`order_${tag}m`, null);
      cfg['emails.payment_failed'] = false;
      await hook(`order_${tag}m`);
      expect(await quiet(email('payer'))).toHaveLength(0);
    });

    it('a grant of 0 emails the admins; an off switch does not', async () => {
      const grant = (amount_paise: number) =>
        http()
          .post(`/api/v1/super/billing/schools/${school.id}/grant`)
          .set(as('super'))
          .send({ plan: 'starter', days: 30, amount_paise })
          .expect(201);
      await grant(0);
      const [m] = await mailTo(email('admin'));
      expect(m.subject).toBe('Your Bodhira.ai plan is active');
      expect(m.text).toContain('Granted by: Bodhira.ai');
      expect(m.text).toContain('Period: ');
      expect(m.text).toContain('/app/billing');
      mail.mockClear();
      cfg['emails.plan_activated'] = false;
      await grant(0);
      expect(await quiet(email('admin'))).toHaveLength(0);
    });
  });
});
