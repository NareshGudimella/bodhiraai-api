process.env.TZ = 'UTC';

import { randomBytes } from 'node:crypto';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { gt, inArray, like } from 'drizzle-orm';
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
  email_reminders,
  login_events,
  personal_access_tokens,
  subscriptions,
  users,
} from '../src/db/schema';
import { CmWhatsappClient } from '../src/integrations/cm-whatsapp.client';
import { WHATSAPP_TEMPLATES } from '../src/integrations/whatsapp-templates';
import { MailService } from '../src/mail/mail.service';
import { NoticeMail } from '../src/mail/notice-mail.service';
import { istDate, PlanReminders } from '../src/mail/plan-reminders';
import { stubIntegrations } from './integrations';

loadEnv();

const tag = randomBytes(3).toString('hex');
const PW = 'Str0ng!Passw0rd';
const NEW = 'N3w!Passw0rd#x';
let seq = 0;
/** A unique 10-digit Indian mobile number per call. */
const phone = () =>
  `9${(parseInt(tag, 16) % 1e5).toString().padStart(5, '0')}${String(1000 + seq++)}`;

/** not in legacy (2026-12-06): the WhatsApp twins of the transactional emails; CM.com is never called (sendTemplate is mocked). */
jest.setTimeout(60_000);

describe('WhatsApp notices (e2e)', () => {
  let app: NestExpressApplication;
  let db: Db;
  let wa: jest.SpyInstance;
  let integrations: ReturnType<typeof stubIntegrations>;
  let notices: NoticeMail;
  let tokens: TokenService;
  let cfg: Record<string, unknown> = {};
  let maxReminder = 0n;
  const ids: Record<string, bigint> = {};
  const t: Record<string, string> = {};
  const http = () => request(app.getHttpServer());
  const stamps = { created_at: new Date(), updated_at: new Date() };
  const email = (k: string) => `wan-${tag}-${k}@bodhira.test`;
  const TPL = Object.fromEntries(
    Object.keys(WHATSAPP_TEMPLATES).map((k) => [k, `tpl_${k}`]),
  );
  const allOn = () =>
    integrations.set('whatsapp', {
      enabled: true,
      api_key: 'k',
      namespace: 'ns',
      sender: '+91 91334 56737',
      ...TPL,
    });
  /** The sends to this number, as [template, params]. */
  const sentTo = (p: string) =>
    wa.mock.calls
      .filter((c) => c[1] === p)
      .map((c) => [c[2], c[3]] as [string, string[]]);
  const sentToEventually = async (p: string, n = 1) => {
    for (let i = 0; i < 100 && sentTo(p).length < n; i++)
      await new Promise((r) => setTimeout(r, 20));
    return sentTo(p);
  };
  const quiet = async (p: string) => {
    await new Promise((r) => setTimeout(r, 300));
    return sentTo(p);
  };

  async function mk(
    who: string,
    role: string,
    extra: Partial<typeof users.$inferInsert> = {},
  ) {
    const [u] = await db
      .insert(users)
      .values({
        name: `Wan ${who}`,
        email: email(who),
        password: await hashPassword(PW),
        role,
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
    notices = app.get(NoticeMail);
    jest.spyOn(app.get(MailService), 'send').mockResolvedValue(undefined);
    jest
      .spyOn(app.get(SettingsService), 'get')
      .mockImplementation((k: string) => Promise.resolve(cfg[k] ?? null));
    integrations = stubIntegrations(app);
    wa = jest
      .spyOn(app.get(CmWhatsappClient), 'sendTemplate')
      .mockResolvedValue('ref');
    const last = await db.query.email_reminders.findFirst({
      orderBy: (r, { desc }) => [desc(r.id)],
    });
    maxReminder = last?.id ?? 0n;
    await mk('super', 'super_admin');
  });

  beforeEach(() => {
    wa.mockClear();
    cfg = {};
    allOn();
  });

  afterAll(async () => {
    if (db) {
      const mine = await db
        .select({ id: users.id })
        .from(users)
        .where(like(users.email, `wan-${tag}-%`));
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
        .delete(email_reminders)
        .where(gt(email_reminders.id, maxReminder));
    }
    await app?.close();
  });

  it('GET /super/integrations returns the template registry (and no secret)', async () => {
    const res = await http()
      .get('/api/v1/super/integrations')
      .set('Authorization', `Bearer ${t.super}`)
      .expect(200);
    const w = res.body.data.whatsapp;
    expect(w.templates).toEqual(JSON.parse(JSON.stringify(WHATSAPP_TEMPLATES)));
    expect(Object.keys(w.templates)).toHaveLength(12);
    for (const k of Object.keys(WHATSAPP_TEMPLATES))
      expect(k in w.values).toBe(true);
    expect(res.body.data.sms.templates).toBeUndefined();
  });

  it('welcome after sign-up: name and app link; silent when off, unset, inactive or no phone', async () => {
    const signUp = (k: string, p?: string) =>
      http()
        .post('/api/v1/auth/register')
        .send({
          name: 'Asha Rao',
          email: email(k),
          ...(p && { phone: p }),
          password: PW,
          password_confirmation: PW,
          role: 'student',
        });
    const p1 = phone();
    expect((await signUp('w1', p1)).status).toBe(201);
    const [[tpl, params]] = await sentToEventually(p1);
    expect(tpl).toBe('tpl_welcome_template');
    expect(params).toHaveLength(2);
    expect(params[0]).toBe('Asha');
    expect(params[1]).toMatch(/\/get-app$/);

    cfg['emails.welcome'] = false;
    const p2 = phone();
    expect((await signUp('w2', p2)).status).toBe(201);
    expect(await quiet(p2)).toHaveLength(0);
    cfg = {};

    integrations.set('whatsapp', { welcome_template: null });
    const p3 = phone();
    expect((await signUp('w3', p3)).status).toBe(201);
    expect(await quiet(p3)).toHaveLength(0);

    integrations.set('whatsapp', {
      welcome_template: 'tpl_welcome_template',
      enabled: false,
    });
    const p4 = phone();
    expect((await signUp('w4', p4)).status).toBe(201);
    expect(await quiet(p4)).toHaveLength(0);

    allOn();
    wa.mockClear();
    expect((await signUp('w5')).status).toBe(201);
    await new Promise((r) => setTimeout(r, 300));
    expect(wa).not.toHaveBeenCalled();
  });

  it('a failing WhatsApp send never fails the request', async () => {
    wa.mockRejectedValueOnce(new Error('CM.com down'));
    const p = phone();
    const res = await http()
      .post('/api/v1/auth/register')
      .send({
        name: 'Fail Safe',
        email: email('fail'),
        phone: p,
        password: PW,
        password_confirmation: PW,
        role: 'student',
      });
    expect(res.status).toBe(201);
    await sentToEventually(p);
  });

  it('password changed: name, IST time and reset link', async () => {
    const p = phone();
    await mk('pw', 'student', { phone: p, name: 'Pat Wan' });
    await http()
      .post('/api/v1/me/password')
      .set('Authorization', `Bearer ${t.pw}`)
      .send({ current_password: PW, password: NEW, password_confirmation: NEW })
      .expect(200);
    const [[tpl, params]] = await sentToEventually(p);
    expect(tpl).toBe('tpl_password_changed_template');
    expect(params[0]).toBe('Pat Wan');
    expect(params[1]).toMatch(/^\d{1,2} \w{3} \d{4}, \d{1,2}:\d{2} (am|pm)$/);
    expect(params[2]).toMatch(/\/forgot-password$/);
  });

  it('account ready, payment failed, plan activated', async () => {
    const p = phone();
    await notices.accountCreated({
      name: 'Ann Made',
      email: null,
      phone: p,
      school_id: null,
    });
    const [[tpl, params]] = await sentToEventually(p);
    expect(tpl).toBe('tpl_account_ready_template');
    expect(params.slice(0, 2)).toEqual(['Ann Made', 'Bodhira.ai']);
    expect(params[2]).toMatch(/\/login$/);

    const q = phone();
    await notices.paymentFailed(
      {
        kind: 'individual',
        plan: 'no_such_plan',
        amount_paise: 118000n,
        failure_reason: null,
      },
      { name: 'Pay Er', emails: [], phones: [q] },
    );
    const [[tpl2, params2]] = await sentToEventually(q);
    expect(tpl2).toBe('tpl_payment_failed_template');
    expect(params2.slice(0, 3)).toEqual([
      'Pay Er',
      '₹1,180.00',
      'no_such_plan',
    ]);
    expect(params2[3]).toMatch(/\/app\/plan$/);

    const r = phone();
    await notices.planActivated(
      {
        plan: 'basic',
        start: new Date('2026-12-01T00:00:00Z'),
        end: new Date('2026-12-31T00:00:00Z'),
      },
      { name: 'Sch Admin', emails: [], phones: [r] },
    );
    const [[tpl3, params3]] = await sentToEventually(r);
    expect(tpl3).toBe('tpl_plan_activated_template');
    expect(params3[0]).toBe('Sch Admin');
    expect(params3[2]).toBe('31 Dec 2026');
    expect(params3[3]).toMatch(/\/app\/billing$/);

    // switched off: no WhatsApp either
    cfg['emails.plan_activated'] = false;
    const s = phone();
    await notices.planActivated(
      { plan: 'basic', start: new Date(), end: new Date() },
      { name: 'x', emails: [], phones: [s] },
    );
    expect(sentTo(s)).toHaveLength(0);
  });

  it('plan reminders: 7 and 1 days ahead, and ended, once each', async () => {
    const mkSub = async (who: string, end: string) => {
      const u = await mk(who, 'student', {
        phone: phone(),
        name: `Wan ${who}`,
      });
      await db.insert(subscriptions).values({
        subscribable_type: 'App\\Models\\User',
        subscribable_id: u.id,
        plan: 'individual_basic',
        status: 'active',
        current_period_end: new Date(`${end}T00:00:00Z`),
        ...stamps,
      });
      return u.phone as string;
    };
    const p7 = await mkSub('r7', istDate(7));
    const p1 = await mkSub('r1', istDate(1));
    const p0 = await mkSub('r0', istDate(0));
    const reminders = app.get(PlanReminders);
    await reminders.run();
    const [[t7, a7]] = sentTo(p7);
    expect(t7).toBe('tpl_plan_reminder_template');
    expect(a7).toHaveLength(4);
    expect(a7[0]).toBe('Wan r7');
    expect(a7[3]).toMatch(/\/app\/plan$/);
    expect(sentTo(p1)[0][0]).toBe('tpl_plan_reminder_template');
    const [[t0, a0]] = sentTo(p0);
    expect(t0).toBe('tpl_plan_ended_template');
    expect(a0).toHaveLength(3);
    wa.mockClear();
    await reminders.run();
    expect(sentTo(p7)).toHaveLength(0); // once
  });
});
