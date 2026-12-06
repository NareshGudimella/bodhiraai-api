process.env.TZ = 'UTC';

import { createHmac, randomBytes } from 'node:crypto';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { and, eq, inArray, like, or } from 'drizzle-orm';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { TokenService } from '../src/auth/token.service';
import { USER_MORPH } from '../src/billing/billing.constants';
import { signInvoiceLink } from '../src/billing/invoice-link';
import { loadEnv } from '../src/config/env';
import { DB, type Db } from '../src/db/db';
import {
  audit_logs,
  invoices,
  notifications,
  parent_student,
  payments,
  personal_access_tokens,
  schools,
  subscriptions,
  users,
} from '../src/db/schema';
import { CmWhatsappClient } from '../src/integrations/cm-whatsapp.client';
import { MailService } from '../src/mail/mail.service';
import { stubIntegrations } from './integrations';
import { startS3Stub, STUB_STORAGE, type S3Stub } from './s3-stub';

loadEnv();

const tag = randomBytes(3).toString('hex');
const KEY = 'e2e-key-secret';
const HOOK = 'e2e-hook-secret';
const hmac = (data: string, secret: string) =>
  createHmac('sha256', secret).update(data).digest('hex');
const digits = String(parseInt(tag, 16) % 1e7).padStart(7, '0');
const phone = (n: number) => `9${digits}${String(n).padStart(2, '0')}`;

/** not in legacy (2026-12-05): an invoice, its email and WhatsApp for every successful payment. Removes its own rows. */
describe('Invoice generation and delivery (e2e)', () => {
  let app: NestExpressApplication;
  let db: Db;
  let s3: S3Stub;
  let settings: ReturnType<typeof stubIntegrations>;
  let fetchSpy: jest.SpiedFunction<typeof fetch>;
  let mailSpy: jest.SpyInstance;
  let waSpy: jest.SpyInstance;
  let schoolId: bigint;
  const ids: Record<string, bigint> = {};
  const subs: Record<string, bigint> = {};
  const r2Before = process.env.R2_ENDPOINT;
  const t: Record<string, string> = {};
  const email = (k: string) => `inv-${tag}-${k}@bodhira.test`;
  const as = (who: string) => ({ Authorization: `Bearer ${t[who]}` });
  const http = () => request(app.getHttpServer());
  let n = 0;
  const sign = (order: string, payment: string) =>
    hmac(`${order}|${payment}`, KEY);
  const order = async (who: string) =>
    (
      await http()
        .get(`/api/v1/billing/checkout/${subs[who]}?cycle=monthly`)
        .set(as(who))
        .expect(200)
    ).body.data.order_id as string;
  const complete = (who: string, body: object) =>
    http()
      .post(`/api/v1/billing/checkout/${subs[who]}/complete`)
      .set(as(who))
      .send({ cycle: 'monthly', ...body });
  const hook = (event: object) => {
    const raw = JSON.stringify(event);
    return http()
      .post('/webhooks/razorpay')
      .set('Content-Type', 'application/json')
      .set('X-Razorpay-Signature', hmac(raw, HOOK))
      .send(raw);
  };
  const captured = (orderId: string, payId: string, amount?: number) => ({
    event: 'payment.captured',
    payload: {
      payment: {
        entity: { id: payId, order_id: orderId, amount, method: 'upi' },
      },
    },
  });
  const ofPayment = async (orderId: string) => {
    const p = (await db.query.payments.findFirst({
      where: eq(payments.gateway_order_id, orderId),
    }))!;
    return {
      p,
      count: await db.$count(invoices, eq(invoices.payment_id, p.id)),
      i: await db.query.invoices.findFirst({
        where: eq(invoices.payment_id, p.id),
      }),
    };
  };
  const schoolOrder = async (amount = 999900) => {
    const orderId = `order_inv${tag}${++n}`;
    await db.insert(payments).values({
      school_id: schoolId,
      gateway: 'razorpay',
      gateway_order_id: orderId,
      plan: 'starter',
      amount_paise: BigInt(amount),
      status: 'pending',
      created_at: new Date(),
      updated_at: new Date(),
    });
    return orderId;
  };
  const mails = () =>
    mailSpy.mock.calls.map(
      (c) =>
        c[0] as {
          to: { address: string };
          subject: string;
          text: string;
          attachments: { filename: string; content: Buffer }[];
        },
    );
  const sentWa = () =>
    waSpy.mock.calls.map((c) => ({
      phone: c[1] as string,
      template: c[2] as string,
      params: c[3] as string[],
    }));

  beforeAll(async () => {
    s3 = await startS3Stub();
    process.env.R2_ENDPOINT = s3.endpoint;
    fetchSpy = jest.spyOn(global, 'fetch').mockImplementation((url) => {
      if (url !== 'https://api.razorpay.com/v1/orders')
        throw new Error('unexpected fetch');
      return Promise.resolve(
        new Response(JSON.stringify({ id: `order_inv${tag}c${++n}` })),
      );
    });
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = configureApp(
      moduleRef.createNestApplication<NestExpressApplication>(),
    );
    await app.init();
    settings = stubIntegrations(app);
    settings.set('payments', {
      gateway: 'razorpay',
      razorpay_key_id: 'rzp_test_e2e',
      razorpay_key_secret: KEY,
      razorpay_webhook_secret: HOOK,
    });
    settings.set('storage', STUB_STORAGE);
    settings.set('whatsapp', {
      enabled: true,
      api_key: 'tok',
      namespace: 'ns',
      payment_template: 'pay_ok_tpl',
      invoice_template: 'invoice_tpl',
    });
    mailSpy = jest.spyOn(app.get(MailService), 'send').mockResolvedValue();
    waSpy = jest
      .spyOn(app.get(CmWhatsappClient), 'sendTemplate')
      .mockResolvedValue('ref');
    db = app.get<Db>(DB);
    const tokens = app.get(TokenService);
    const now = new Date();
    const [school] = await db
      .insert(schools)
      .values({
        name: `Invoice School ${tag}`,
        slug: `inv-${tag}`,
        code: `INV${tag}`.toUpperCase(),
        email: email('school'),
        phone: phone(1),
        address: '1 Test Road',
        city: 'Hyderabad',
        state: 'TS',
        settings: JSON.stringify({ gstin: '36ABCDE1234F1Z5' }),
        created_at: now,
        updated_at: now,
      })
      .returning();
    schoolId = school.id;
    const mk = async (
      k: string,
      role: string,
      extra: Partial<typeof users.$inferInsert> = {},
    ) => {
      const [u] = await db
        .insert(users)
        .values({
          name: `Inv ${k}`,
          email: email(k),
          password: 'x',
          role,
          status: 'active',
          created_at: now,
          updated_at: now,
          ...extra,
        })
        .returning();
      ids[k] = u.id;
      t[k] = await tokens.issue(u, 'e2e', [`role:${role}`]);
      return u;
    };
    for (const role of ['super_admin', 'accounts', 'sales'])
      await mk(role, role);
    // Admin A shares the school's phone (written another way); B shares its email in capitals; C is inactive.
    await mk('adminA', 'admin', {
      school_id: schoolId,
      phone: `+91 ${phone(1).slice(0, 5)} ${phone(1).slice(5)}`,
    });
    await mk('adminB', 'admin', {
      school_id: schoolId,
      email: email('school').toUpperCase(),
      phone: phone(2),
    });
    await mk('adminC', 'admin', {
      school_id: schoolId,
      status: 'inactive',
      phone: phone(3),
    });
    await mk('student', 'student', { phone: phone(4) });
    await mk('kid', 'student', { email: null });
    const parent = await mk('parent', 'parent', { phone: phone(5) });
    await db.insert(parent_student).values({
      parent_id: parent.id,
      student_id: ids.kid,
      created_at: now,
      updated_at: now,
    });
    for (const who of ['student', 'kid']) {
      const [s] = await db
        .insert(subscriptions)
        .values({
          subscribable_type: USER_MORPH,
          subscribable_id: ids[who],
          plan: 'individual_basic',
          status: 'incomplete',
          created_at: now,
          updated_at: now,
        })
        .returning();
      subs[who] = s.id;
    }
  });

  afterAll(async () => {
    if (db) {
      const mine = await db
        .select({ id: users.id })
        .from(users)
        .where(like(users.email, `inv-${tag}-%`));
      const uids = [
        ...new Set([...mine.map((r) => r.id), ...Object.values(ids)]),
      ];
      if (schoolId)
        await db.delete(invoices).where(eq(invoices.school_id, schoolId));
      if (uids.length) {
        await db.delete(audit_logs).where(inArray(audit_logs.user_id, uids));
        await db.delete(invoices).where(inArray(invoices.user_id, uids));
        await db
          .delete(payments)
          .where(
            or(
              inArray(payments.user_id, uids),
              schoolId ? eq(payments.school_id, schoolId) : undefined,
            ),
          );
        await db
          .delete(notifications)
          .where(inArray(notifications.notifiable_id, uids));
        await db
          .delete(subscriptions)
          .where(inArray(subscriptions.subscribable_id, uids));
        await db
          .delete(personal_access_tokens)
          .where(inArray(personal_access_tokens.tokenable_id, uids));
        await db.delete(users).where(inArray(users.id, uids));
      }
      if (schoolId) await db.delete(schools).where(eq(schools.id, schoolId));
    }
    await s3?.close();
    if (r2Before === undefined) delete process.env.R2_ENDPOINT;
    else process.env.R2_ENDPOINT = r2Before;
    await app?.close();
    fetchSpy.mockRestore();
    mailSpy.mockRestore();
    waSpy.mockRestore();
  });

  beforeEach(() => {
    mailSpy.mockClear();
    waSpy.mockClear();
  });

  describe('a student', () => {
    it('gets one invoice on the verified checkout, emailed with the PDF and sent on WhatsApp', async () => {
      const o = await order('student');
      await complete('student', {
        razorpay_order_id: o,
        razorpay_payment_id: 'pay_s1',
        razorpay_signature: sign(o, 'pay_s1'),
      }).expect(200);
      const { i, count } = await ofPayment(o);
      expect(count).toBe(1);
      expect(i).toEqual(
        expect.objectContaining({
          status: 'paid',
          user_id: ids.student,
          pdf_path: expect.stringContaining('invoices/') as string,
        }),
      );
      expect(i!.email_sent_at).not.toBeNull();
      expect(i!.whatsapp_sent_at).not.toBeNull();
      expect(i!.delivery_error).toBeNull();
      const [m] = mails();
      expect(mails()).toHaveLength(1);
      expect(m.to.address).toBe(email('student'));
      expect(m.attachments[0].filename).toBe(`${i!.number}.pdf`);
      expect(m.attachments[0].content.subarray(0, 4).toString()).toBe('%PDF');
      expect(m.text).toContain(i!.number);
      expect(m.text).toContain('pay_s1');
      expect(m.text).toContain('₹');
      const wa = sentWa();
      expect(wa.map((x) => x.template)).toEqual(['pay_ok_tpl', 'invoice_tpl']);
      expect(wa[0].phone).toBe(phone(4));
      expect(wa[0].params).toEqual([
        'Inv student',
        expect.stringMatching(/^₹[\d,]+\.\d\d$/) as string,
        'Individual Basic',
        i!.number,
      ]);
      expect(wa[1].params.slice(0, 2)).toEqual(['Inv student', i!.number]);
      expect(wa[1].params[3]).toContain('/api/v1/public/invoices/');
      const note = await db.query.notifications.findFirst({
        where: eq(notifications.notifiable_id, ids.student),
      });
      expect(JSON.parse(note!.data).body).toBe(
        `Payment received — invoice ${i!.number}`,
      );
      // A replay of the completion issues and sends nothing more.
      await complete('student', {
        razorpay_order_id: o,
        razorpay_payment_id: 'pay_s1',
        razorpay_signature: sign(o, 'pay_s1'),
      }).expect(200);
      expect((await ofPayment(o)).count).toBe(1);
      expect(mails()).toHaveLength(1);
    });

    it('the webhook path issues once, however often it is redelivered', async () => {
      const o = await order('student');
      const { p } = await ofPayment(o);
      const ev = captured(o, 'pay_s2', Number(p.amount_paise));
      await hook(ev).expect(200);
      await hook(ev).expect(200);
      expect((await ofPayment(o)).count).toBe(1);
      expect(mails()).toHaveLength(1);
    });

    it('issues nothing for a failed or pending payment', async () => {
      const failed = await order('kid');
      await complete('kid', {
        razorpay_order_id: failed,
        razorpay_payment_id: 'pay_bad',
        razorpay_signature: 'nope',
      }).expect(422);
      await hook({
        event: 'payment.failed',
        payload: {
          payment: { entity: { id: 'pay_f', order_id: failed } },
        },
      }).expect(200);
      const pending = await order('kid');
      expect((await ofPayment(failed)).count).toBe(0);
      expect((await ofPayment(pending)).count).toBe(0);
      // 2026-12-06: a failed payment emails the payer a notice (no invoice, no PDF).
      expect(mails().map((m) => m.subject)).toEqual([
        "Your Bodhira.ai payment didn't go through",
      ]);
      expect(mails()[0].attachments ?? []).toHaveLength(0);
      expect(sentWa()).toHaveLength(0);
    });

    it('a student with no email or phone is reached through the parent', async () => {
      const o = await order('kid');
      const { p } = await ofPayment(o);
      await hook(captured(o, 'pay_k', Number(p.amount_paise))).expect(200);
      expect(mails().map((m) => m.to.address)).toEqual([email('parent')]);
      expect(sentWa().map((x) => x.phone)).toEqual([phone(5), phone(5)]);
    });
  });

  describe('an institution', () => {
    let o: string;
    it('gets one invoice on the webhook, billed to its details, to deduped recipients', async () => {
      o = await schoolOrder();
      const ev = captured(o, 'pay_sc1');
      await hook(ev).expect(200);
      await hook(ev).expect(200); // redelivery
      const { i, count, p } = await ofPayment(o);
      expect(p.status).toBe('paid');
      expect(count).toBe(1);
      expect(i).toEqual(
        expect.objectContaining({
          user_id: null,
          school_id: schoolId,
          status: 'paid',
          billing_name: `Invoice School ${tag}`,
          billing_address: '1 Test Road, Hyderabad, TS, India',
          billing_gstin: '36ABCDE1234F1Z5',
          tax_paise: 0n,
          total_paise: 999900n,
        }),
      );
      expect(
        mails()
          .map((m) => m.to.address.toLowerCase())
          .sort(),
      ).toEqual(
        [email('school'), email('adminA')].map((e) => e.toLowerCase()).sort(),
      );
      expect(mails().every((m) => m.attachments.length === 1)).toBe(true);
      // School phone and admin A's are one number; B's is another; C is inactive.
      const phones = sentWa().map((x) => x.phone);
      expect(new Set(phones)).toEqual(new Set([phone(1), phone(2)]));
      expect(phones).toHaveLength(4);
      const notified = await db.query.notifications.findMany({
        where: inArray(notifications.notifiable_id, [
          ids.adminA,
          ids.adminB,
          ids.adminC,
        ]),
      });
      expect(new Set(notified.map((x) => x.notifiable_id))).toEqual(
        new Set([ids.adminA, ids.adminB]),
      );
    });

    it('lists it with its delivery state for the admin, who downloads it; others cannot', async () => {
      const list = await http()
        .get('/api/v1/admin/billing/invoices')
        .set(as('adminA'))
        .expect(200);
      expect(list.body.data[0]).toEqual(
        expect.objectContaining({
          total_paise: 999900,
          failed: false,
          email_sent_at: expect.any(String) as string,
          whatsapp_sent_at: expect.any(String) as string,
        }),
      );
      const idx = await http()
        .get('/api/v1/admin/billing')
        .set(as('adminA'))
        .expect(200);
      const pay = idx.body.data.payments.find(
        (x: { gateway_order_id: string }) => x.gateway_order_id === o,
      );
      expect(pay.invoice.number).toBe(list.body.data[0].number);
      expect(pay.invoice.whatsapp_sent_at).toEqual(expect.any(String));
      const id = list.body.data[0].id;
      const dl = await http()
        .get(`/api/v1/admin/billing/invoices/${id}/download`)
        .set(as('adminA'))
        .expect(200);
      expect(dl.headers['content-type']).toContain('application/pdf');
      await http()
        .get(`/api/v1/admin/billing/invoices/${id}/download`)
        .set(as('student'))
        .expect(403);
      await http()
        .get(`/api/v1/billing/invoices/${id}/download`)
        .set(as('student'))
        .expect(403);
    });

    it('a manual grant with an amount gets a manual invoice; one with none gets nothing', async () => {
      const grant = (amount: number) =>
        http()
          .post(`/api/v1/super/billing/schools/${schoolId}/grant`)
          .set(as('super_admin'))
          .send({ plan: 'pro', days: 30, amount_paise: amount, note: 'wire' });
      const before = await db.$count(
        invoices,
        eq(invoices.school_id, schoolId),
      );
      await grant(0).expect(201);
      expect(await db.$count(invoices, eq(invoices.school_id, schoolId))).toBe(
        before,
      );
      await grant(500000).expect(201);
      const latest = (
        await db.query.invoices.findMany({
          where: eq(invoices.school_id, schoolId),
        })
      ).sort((a, b) => Number(b.id - a.id))[0];
      expect(latest.meta).toContain('"manual":true');
      expect(latest.cycle).toBe('30 days');
      expect(latest.total_paise).toBe(500000n);
      expect(await db.$count(invoices, eq(invoices.school_id, schoolId))).toBe(
        before + 1,
      );
    });
  });

  describe('delivery', () => {
    it('a failing email or WhatsApp never fails the payment, is recorded, and Resend repairs it', async () => {
      mailSpy.mockRejectedValue(new Error('SMTP down for a@b.com'));
      waSpy.mockRejectedValue(new Error('CM.com: HTTP 500'));
      const o = await order('student');
      const { p } = await ofPayment(o);
      await complete('student', {
        razorpay_order_id: o,
        razorpay_payment_id: 'pay_f1',
        razorpay_signature: sign(o, 'pay_f1'),
      }).expect(200);
      let { i } = await ofPayment(o);
      expect(p.status).toBe('pending');
      expect(i).toEqual(
        expect.objectContaining({ status: 'paid', email_sent_at: null }),
      );
      expect(i!.delivery_error).toContain('Email: SMTP down for [email]');
      expect(i!.delivery_error).toContain('WhatsApp: CM.com');
      mailSpy.mockResolvedValue(undefined);
      waSpy.mockResolvedValue('ref');
      mailSpy.mockClear();
      waSpy.mockClear();
      // Resend: staff only.
      for (const who of ['student', 'adminA', 'sales'])
        await http()
          .post(`/api/v1/super/invoices/${i!.id}/resend`)
          .set(as(who))
          .expect(403);
      const res = await http()
        .post(`/api/v1/super/payments/${p.id}/resend-invoice`)
        .set(as('accounts'))
        .expect(201);
      expect(res.body.data.failed).toBe(false);
      await http()
        .post(`/api/v1/super/invoices/${i!.id}/resend`)
        .set(as('super_admin'))
        .expect(201);
      i = (await ofPayment(o)).i;
      expect(i!.email_sent_at).not.toBeNull();
      expect(i!.whatsapp_sent_at).not.toBeNull();
      expect(i!.delivery_error).toBeNull();
      expect(mails()).toHaveLength(2); // once for each resend: a resend is a full send
      // not in legacy (2026-12-06): each resend is audited.
      const resends = await db
        .select()
        .from(audit_logs)
        .where(
          and(
            eq(audit_logs.action, 'invoice.resent'),
            eq(audit_logs.subject_id, i!.id),
          ),
        );
      expect(resends.map((r) => r.user_id).sort()).toEqual(
        [ids.accounts, ids.super_admin].sort(),
      );
      // The staff lists show it.
      const list = await http()
        .get(`/api/v1/super/invoices?q=${email('student')}`)
        .set(as('accounts'))
        .expect(200);
      expect(list.body.data[0].delivery).toEqual(
        expect.objectContaining({ failed: false }),
      );
      const tx = await http()
        .get(`/api/v1/super/payments/transactions?q=${email('student')}`)
        .set(as('accounts'))
        .expect(200);
      expect(
        tx.body.data.find((x: { id: number }) => x.id === Number(p.id)).invoice,
      ).toEqual(expect.objectContaining({ number: i!.number }));
    });

    it('lists institution invoices for staff too', async () => {
      const list = await http()
        .get(`/api/v1/super/invoices?q=${`BDH-INV`}&per_page=100`)
        .set(as('super_admin'))
        .expect(200);
      expect(
        list.body.data.some(
          (x: { school: { id: number } | null }) =>
            x.school?.id === Number(schoolId),
        ),
      ).toBe(true);
    });

    it('sends one WhatsApp when one template is set, and none when WhatsApp is off', async () => {
      settings.set('whatsapp', { payment_template: null });
      const o = await schoolOrder(100000);
      await hook(captured(o, 'pay_sc2')).expect(200);
      const phones = sentWa();
      expect(phones.map((x) => x.template)).toEqual(
        Array(2).fill('invoice_tpl'),
      );
      waSpy.mockClear();
      settings.set('whatsapp', { enabled: false });
      const o2 = await schoolOrder(100000);
      await hook(captured(o2, 'pay_sc3')).expect(200);
      expect(sentWa()).toHaveLength(0);
      expect((await ofPayment(o2)).i!.whatsapp_sent_at).toBeNull();
      expect(mails().length).toBeGreaterThan(0);
      settings.set('whatsapp', {
        enabled: true,
        payment_template: 'pay_ok_tpl',
      });
    });
  });

  describe('the public invoice link', () => {
    it('serves the PDF while valid, and is refused when expired, altered or guessed', async () => {
      const i = (await db.query.invoices.findFirst({
        where: eq(invoices.user_id, ids.student),
      }))!;
      const path = (url: string) => url.slice(url.indexOf('/api/v1/'));
      const good = path(signInvoiceLink(i.public_id));
      const ok = await http().get(good).expect(200);
      expect(ok.headers['content-type']).toContain('application/pdf');
      expect(ok.body.subarray(0, 4).toString()).toBe('%PDF');
      await http()
        .get(path(signInvoiceLink(i.public_id, Date.now() - 8 * 86_400_000)))
        .expect(404);
      await http().get(good.replace(/sig=./, 'sig=A')).expect(404);
      await http()
        .get(good.replace(/exp=\d+/, 'exp=99999999999'))
        .expect(404);
      await http()
        .get(`/api/v1/public/invoices/${i.public_id}/pdf`)
        .expect(404);
      // The number or id can't stand in for the signed id, and another invoice's signature doesn't fit.
      const other = path(signInvoiceLink('x'.repeat(i.public_id.length)));
      await http().get(other).expect(404);
      await http()
        .get(good.replace(i.public_id, String(i.id)))
        .expect(404);
    });
  });
});
