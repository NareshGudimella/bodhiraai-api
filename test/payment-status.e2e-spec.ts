process.env.TZ = 'UTC';

import { createHmac, randomBytes } from 'node:crypto';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { and, eq, gt, inArray, like, max, or } from 'drizzle-orm';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { SessionCleanup } from '../src/auth/session-cleanup';
import { TokenService } from '../src/auth/token.service';
import { USER_MORPH } from '../src/billing/billing.constants';
import { loadEnv } from '../src/config/env';
import { DB, type Db } from '../src/db/db';
import {
  invoices,
  payment_events,
  payments,
  personal_access_tokens,
  subscriptions,
  users,
} from '../src/db/schema';
import { stubIntegrations } from './integrations';
import { startS3Stub, STUB_STORAGE, type S3Stub } from './s3-stub';

loadEnv();

const tag = randomBytes(3).toString('hex');
const KEY = 'e2e-key-secret';
const HOOK = 'e2e-hook-secret';
const GW = `pst${tag}`; // the gateway name of the seeded rows, so figures are exact
const DAY = 86_400_000;
const hmac = (data: string, secret: string) =>
  createHmac('sha256', secret).update(data).digest('hex');
const istDay = (t: number) =>
  new Date(t + 19_800_000).toISOString().slice(0, 10);

/** not in legacy (2026-12-05): the payment ledger for student checkouts, webhook log and the status dashboard. Removes its own rows. */
describe('Payment status dashboard (e2e)', () => {
  let app: NestExpressApplication;
  let db: Db;
  let s3: S3Stub;
  let settings: ReturnType<typeof stubIntegrations>;
  let fetchSpy: jest.SpiedFunction<typeof fetch>;
  let studentId: bigint;
  let subId: bigint;
  let maxEvent: bigint;
  let schoolId: bigint;
  const r2Before = process.env.R2_ENDPOINT;
  const t: Record<string, string> = {};
  const email = (k: string) => `ps-${tag}-${k}@bodhira.test`;
  const as = (who: string) => ({ Authorization: `Bearer ${t[who]}` });
  const http = () => request(app.getHttpServer());
  const RAZORPAY = {
    gateway: 'razorpay',
    razorpay_key_id: 'rzp_test_e2e',
    razorpay_key_secret: KEY,
    razorpay_webhook_secret: HOOK,
  } as const;
  const sign = (order: string, payment: string) =>
    hmac(`${order}|${payment}`, KEY);
  const order = async (cycle: string) =>
    (
      await http()
        .get(`/api/v1/billing/checkout/${subId}?cycle=${cycle}`)
        .set(as('student'))
        .expect(200)
    ).body.data.order_id as string;
  const complete = (body: object) =>
    http()
      .post(`/api/v1/billing/checkout/${subId}/complete`)
      .set(as('student'))
      .send(body);
  const hook = (event: object, secret = HOOK) => {
    const raw = JSON.stringify(event);
    return http()
      .post('/webhooks/razorpay')
      .set('Content-Type', 'application/json')
      .set('X-Razorpay-Signature', hmac(raw, secret))
      .send(raw);
  };
  const captured = (orderId: string, payId: string, amount: number) => ({
    event: 'payment.captured',
    payload: {
      payment: {
        entity: {
          id: payId,
          order_id: orderId,
          amount,
          method: 'upi',
        },
      },
    },
  });
  const row = async (orderId: string) =>
    (await db.query.payments.findFirst({
      where: eq(payments.gateway_order_id, orderId),
    }))!;
  const sub = async () =>
    (await db.query.subscriptions.findFirst({
      where: eq(subscriptions.id, subId),
    }))!;
  const invoiceCount = () =>
    db.$count(invoices, eq(invoices.user_id, studentId));

  beforeAll(async () => {
    s3 = await startS3Stub();
    process.env.R2_ENDPOINT = s3.endpoint;
    let n = 0;
    fetchSpy = jest.spyOn(global, 'fetch').mockImplementation((url) => {
      if (url !== 'https://api.razorpay.com/v1/orders')
        throw new Error('unexpected fetch');
      return Promise.resolve(
        new Response(JSON.stringify({ id: `order_ps${tag}${++n}` })),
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
    settings.set('payments', RAZORPAY);
    settings.set('storage', STUB_STORAGE);
    db = app.get<Db>(DB);
    const tokens = app.get(TokenService);
    const now = new Date();
    for (const role of [
      'student',
      'super_admin',
      'accounts',
      'sales',
      'admin',
      'content_manager',
    ]) {
      const [u] = await db
        .insert(users)
        .values({
          name: `PS ${role}`,
          email: email(role),
          password: 'x',
          role,
          status: 'active',
          created_at: now,
          updated_at: now,
        })
        .returning();
      t[role] = await tokens.issue(u, 'e2e', [`role:${role}`]);
      if (role === 'student') {
        studentId = u.id;
        const [s] = await db
          .insert(subscriptions)
          .values({
            subscribable_type: USER_MORPH,
            subscribable_id: u.id,
            plan: 'individual_basic',
            status: 'incomplete',
            created_at: now,
            updated_at: now,
          })
          .returning();
        subId = s.id;
      }
    }
    schoolId = (await db.query.schools.findFirst())!.id;
    maxEvent =
      (await db.select({ m: max(payment_events.id) }).from(payment_events))[0]
        .m ?? 0n;
  });

  afterAll(async () => {
    if (db) {
      const mine = await db
        .select({ id: users.id })
        .from(users)
        .where(like(users.email, `ps-${tag}-%`));
      const ids = mine.map((r) => r.id);
      if (ids.length) {
        await db.delete(invoices).where(inArray(invoices.user_id, ids));
        await db
          .delete(payments)
          .where(
            or(
              inArray(payments.user_id, ids),
              like(payments.gateway, `${GW}%`),
            ),
          );
        await db
          .delete(payment_events)
          .where(
            and(
              gt(payment_events.id, maxEvent),
              or(
                like(payment_events.order_id, `order_ps${tag}%`),
                and(
                  eq(payment_events.outcome, 'rejected'),
                  eq(payment_events.event, 'unknown'),
                ),
              ),
            ),
          );
        await db
          .delete(subscriptions)
          .where(inArray(subscriptions.subscribable_id, ids));
        await db
          .delete(personal_access_tokens)
          .where(inArray(personal_access_tokens.tokenable_id, ids));
        await db.delete(users).where(inArray(users.id, ids));
      }
    }
    await s3?.close();
    if (r2Before === undefined) delete process.env.R2_ENDPOINT;
    else process.env.R2_ENDPOINT = r2Before;
    await app?.close();
    fetchSpy.mockRestore();
  });

  describe('ledger for student checkouts', () => {
    let o1: string;
    it('records a pending payment when the order is created, once', async () => {
      o1 = await order('monthly');
      await order('monthly');
      const rows = await db.query.payments.findMany({
        where: eq(payments.gateway_order_id, o1),
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toEqual(
        expect.objectContaining({
          kind: 'individual',
          status: 'pending',
          gateway: 'razorpay',
          user_id: studentId,
          subscription_id: subId,
          plan: 'individual_basic',
          school_id: null,
        }),
      );
      expect(Number(rows[0].amount_paise)).toBeGreaterThan(0);
    });

    it('marks the payment failed on a bad signature, with a reason', async () => {
      await complete({
        cycle: 'monthly',
        razorpay_order_id: o1,
        razorpay_payment_id: 'pay_bad',
        razorpay_signature: 'nope',
      }).expect(422);
      expect(await row(o1)).toEqual(
        expect.objectContaining({
          status: 'failed',
          failure_reason: 'Payment could not be verified (signature mismatch)',
        }),
      );
    });

    it('marks it paid on a verified completion, links the invoice, and is never undone', async () => {
      const body = {
        cycle: 'monthly',
        razorpay_order_id: o1,
        razorpay_payment_id: 'pay_ok',
        razorpay_signature: sign(o1, 'pay_ok'),
      };
      await complete(body).expect(200);
      const paid = await row(o1);
      expect(paid).toEqual(
        expect.objectContaining({
          status: 'paid',
          gateway_payment_id: 'pay_ok',
          failure_reason: null,
        }),
      );
      expect(paid.paid_at).not.toBeNull();
      const invoice = await db.query.invoices.findFirst({
        where: eq(invoices.user_id, studentId),
      });
      expect(invoice?.payment_id).toBe(paid.id);
      // 2026-12-05: a replay shows the same invoice (nothing activated twice); a bad signature is refused.
      const again = await complete(body).expect(200);
      expect(again.body.data.id).toBe(Number(invoice!.id));
      await complete({ ...body, razorpay_signature: 'nope' }).expect(422);
      expect((await row(o1)).status).toBe('paid');
    });
  });

  describe('webhooks', () => {
    it('completes a student subscription, once, and a late browser completion changes nothing', async () => {
      const o = await order('yearly');
      const pending = await row(o);
      const event = captured(o, 'pay_wh', Number(pending.amount_paise));
      const before = await invoiceCount();
      await hook(event).expect(200);
      expect(await invoiceCount()).toBe(before + 1);
      const s = await sub();
      expect(s.status).toBe('active');
      expect(s.meta).toContain('"paid_via":"razorpay_webhook"');
      const paid = await row(o);
      expect(paid).toEqual(
        expect.objectContaining({
          status: 'paid',
          gateway_payment_id: 'pay_wh',
          method: 'upi',
        }),
      );
      const invoice = await db.query.invoices.findFirst({
        where: eq(invoices.payment_id, paid.id),
      });
      expect(invoice?.status).toBe('paid');
      // Redelivered, and followed by order.paid: nothing more happens.
      await hook(event).expect(200);
      await hook({
        event: 'order.paid',
        payload: {
          order: { entity: { id: o } },
          payment: {
            entity: {
              id: 'pay_wh',
              order_id: o,
              amount: Number(pending.amount_paise),
            },
          },
        },
      }).expect(200);
      expect(await invoiceCount()).toBe(before + 1);
      // 2026-12-05: the browser arriving afterwards sees the webhook's invoice, with no second one.
      await complete({
        cycle: 'yearly',
        razorpay_order_id: o,
        razorpay_payment_id: 'pay_wh',
        razorpay_signature: sign(o, 'pay_wh'),
      }).expect(200);
      expect(await invoiceCount()).toBe(before + 1);
    });

    it('ignores a captured payment whose amount is not the order total', async () => {
      const o = await order('monthly');
      const before = await invoiceCount();
      await hook(captured(o, 'pay_odd', 100)).expect(200);
      expect(await invoiceCount()).toBe(before);
      expect((await sub()).meta).toContain(`"pending_order_id":"${o}"`);
      expect((await row(o)).status).toBe('pending');
    });

    it('records payment.failed with the gateway reason, and never undoes a paid payment', async () => {
      const o = (await sub()).meta!.match(/"pending_order_id":"([^"]+)"/)![1];
      await hook({
        event: 'payment.failed',
        payload: {
          payment: {
            entity: {
              id: 'pay_f',
              order_id: o,
              method: 'card',
              error_description: 'Card declined by the bank',
            },
          },
        },
      }).expect(200);
      expect(await row(o)).toEqual(
        expect.objectContaining({
          status: 'failed',
          method: 'card',
          failure_reason: 'Card declined by the bank',
        }),
      );
      const paidOrder = (await db.query.payments.findFirst({
        where: and(
          eq(payments.user_id, studentId),
          eq(payments.status, 'paid'),
        ),
      }))!;
      await hook({
        event: 'payment.failed',
        payload: {
          payment: {
            entity: {
              id: 'pay_late',
              order_id: paidOrder.gateway_order_id,
              error_description: 'late',
            },
          },
        },
      }).expect(200);
      expect((await row(paidOrder.gateway_order_id!)).status).toBe('paid');
    });

    it('logs every delivery, without payloads, including rejected signatures', async () => {
      const res = await hook(
        { event: 'payment.captured', payload: {} },
        'wrong',
      ).expect(400);
      expect(res.body.error).toBe('Invalid Razorpay signature');
      const rows = await db.query.payment_events.findMany({
        where: gt(payment_events.id, maxEvent),
      });
      expect(rows).toContainEqual(
        expect.objectContaining({
          gateway: 'razorpay',
          event: 'unknown',
          order_id: null,
          signature_ok: false,
          outcome: 'rejected',
          error: 'Invalid Razorpay signature',
        }),
      );
      const applied = rows.filter(
        (r) =>
          r.order_id?.startsWith(`order_ps${tag}`) && r.outcome === 'applied',
      );
      expect(applied.length).toBeGreaterThanOrEqual(3);
      expect(applied[0]).toEqual(
        expect.objectContaining({
          event: 'payment.captured',
          signature_ok: true,
        }),
      );
      // An event for an unknown order is accepted and logged as ignored.
      await hook(captured('order_nobody', 'pay_x', 1)).expect(200);
      const ignored = await db.query.payment_events.findFirst({
        where: eq(payment_events.order_id, 'order_nobody'),
      });
      expect(ignored?.outcome).toBe('ignored');
      await db
        .delete(payment_events)
        .where(eq(payment_events.order_id, 'order_nobody'));
      const list = await http()
        .get('/api/v1/super/payments/events')
        .set(as('accounts'))
        .expect(200);
      expect(list.body.data[0]).toEqual(
        expect.objectContaining({
          signature_ok: expect.any(Boolean),
          outcome: expect.any(String),
        }),
      );
      expect(JSON.stringify(list.body)).not.toContain('payload');
    });
  });

  describe('dashboard and transactions', () => {
    const today = istDay(Date.now());
    const seed = async () => {
      const at = (ms: number) => new Date(Date.now() - ms);
      const base = { gateway: GW, currency: 'INR', plan: 'pro' };
      const rows = [
        {
          ...base,
          school_id: schoolId,
          status: 'paid',
          amount_paise: 1000n,
          gateway_order_id: `ord-${tag}-1`,
          created_at: at(10 * 60_000),
          paid_at: at(9 * 60_000),
        },
        {
          ...base,
          school_id: schoolId,
          status: 'paid',
          amount_paise: 2000n,
          gateway_order_id: `ord-${tag}-2`,
          created_at: at(20 * 60_000),
          paid_at: at(19 * 60_000),
        },
        {
          ...base,
          kind: 'individual',
          user_id: studentId,
          status: 'failed',
          amount_paise: 500n,
          gateway_order_id: `ord-${tag}-3`,
          failure_reason: '=SUM(1)',
          created_at: at(30 * 60_000),
        },
        {
          ...base,
          school_id: schoolId,
          status: 'pending',
          amount_paise: 700n,
          gateway_order_id: `ord-${tag}-4`,
          created_at: at(2 * 3_600_000),
        },
        {
          ...base,
          school_id: schoolId,
          status: 'pending',
          amount_paise: 300n,
          gateway_order_id: `ord-${tag}-5`,
          created_at: at(60_000),
        },
        {
          ...base,
          school_id: schoolId,
          status: 'paid',
          amount_paise: 4000n,
          gateway_order_id: `ord-${tag}-6`,
          created_at: at(3 * DAY),
          paid_at: at(3 * DAY),
        },
      ];
      await db
        .insert(payments)
        .values(rows.map((r) => ({ ...r, updated_at: r.created_at })));
    };
    beforeAll(seed);
    const dash = (qs = '') =>
      http()
        .get(
          `/api/v1/super/payments/dashboard?gateway=${GW}&from=${istDay(Date.now() - 4 * DAY)}&to=${today}${qs}`,
        )
        .set(as('accounts'));

    it('computes totals, days, breakdowns and the lists', async () => {
      const { body } = await dash().expect(200);
      const d = body.data;
      expect(d.totals).toEqual({
        count: 6,
        paid: 3,
        failed: 1,
        pending: 2,
        success_rate: 0.75,
        paid_amount_paise: 7000,
        failed_amount_paise: 500,
        pending_amount_paise: 1000,
      });
      expect(d.by_day).toHaveLength(5);
      expect(
        d.by_day.reduce((n: number, x: { paid: number }) => n + x.paid, 0),
      ).toBe(3);
      const last = d.by_day[4];
      expect(last.date).toBe(today);
      expect(d.by_day[1]).toEqual({
        date: istDay(Date.now() - 3 * DAY),
        paid: 1,
        failed: 0,
        pending: 0,
        paid_amount_paise: 4000,
      });
      expect(d.by_gateway).toEqual([
        {
          gateway: GW,
          paid: 3,
          failed: 1,
          pending: 2,
          paid_amount_paise: 7000,
        },
      ]);
      expect(d.by_kind).toEqual([
        {
          kind: 'individual',
          paid: 0,
          failed: 1,
          pending: 0,
          paid_amount_paise: 0,
        },
        {
          kind: 'school',
          paid: 3,
          failed: 0,
          pending: 2,
          paid_amount_paise: 7000,
        },
      ]);
      expect(d.stale_pending).toHaveLength(1);
      expect(d.stale_pending[0]).toEqual(
        expect.objectContaining({
          order_id: `ord-${tag}-4`,
          kind: 'school',
          amount_paise: 700,
        }),
      );
      expect(d.recent_failures).toHaveLength(1);
      expect(d.recent_failures[0]).toEqual(
        expect.objectContaining({
          who: `PS student`,
          failure_reason: '=SUM(1)',
        }),
      );
    });

    it('has no rate without finished payments, and filters by kind', async () => {
      const { body } = await dash('&kind=individual').expect(200);
      expect(body.data.totals.success_rate).toBe(0);
      const none = await http()
        .get(`/api/v1/super/payments/dashboard?gateway=nothing${tag}`)
        .set(as('super_admin'))
        .expect(200);
      expect(none.body.data.totals.success_rate).toBeNull();
      expect(none.body.data.by_day).toHaveLength(30); // the default range
    });

    it('reports the gateway status', async () => {
      const g = (await dash().expect(200)).body.data.gateway;
      expect(g).toEqual(
        expect.objectContaining({
          active: 'razorpay',
          mode: 'test',
          webhook_secret_set: true,
          rejected_24h: expect.any(Number),
        }),
      );
      expect(g.rejected_24h).toBeGreaterThanOrEqual(1);
      expect(g.status).toBe('warning');
      expect(g.reason).toContain('rejected');
      expect(g.last_webhook_at).not.toBeNull();
      expect(g.last_paid_at).not.toBeNull();
      settings.set('payments', { razorpay_webhook_secret: null });
      const warn = (await dash().expect(200)).body.data.gateway;
      expect(warn.status).toBe('warning');
      expect(warn.reason).toContain('No webhook secret');
      settings.set('payments', { gateway: 'none' });
      const down = (await dash().expect(200)).body.data.gateway;
      expect(down.status).toBe('down');
      expect(down.reason).toContain('No payment gateway');
      settings.set('payments', RAZORPAY);
    });

    it('validates the range', async () => {
      const bad = (qs: string) =>
        http()
          .get(`/api/v1/super/payments/dashboard?${qs}`)
          .set(as('super_admin'))
          .expect(422);
      await bad('from=2026-12-05&to=2026-12-01');
      await bad('from=2026-02-30');
      await bad('from=yesterday');
      await bad('from=2025-01-01&to=2026-12-01');
    });

    it('lists transactions with filters, search and pages, newest first', async () => {
      const get = (qs: string) =>
        http()
          .get(`/api/v1/super/payments/transactions?gateway=${GW}${qs}`)
          .set(as('accounts'))
          .expect(200);
      const all = await get('&per_page=4');
      expect(all.body.meta).toEqual(
        expect.objectContaining({ total: 6, per_page: 4, last_page: 2 }),
      );
      expect(
        all.body.data.map((r: { order_id: string }) => r.order_id),
      ).toEqual([5, 1, 2, 3].map((n) => `ord-${tag}-${n}`));
      const page2 = await get('&per_page=4&page=2');
      expect(page2.body.data).toHaveLength(2);
      expect((await get('&status=failed')).body.data[0]).toEqual(
        expect.objectContaining({
          kind: 'individual',
          user: {
            id: Number(studentId),
            name: 'PS student',
            email: email('student'),
          },
          school: null,
          failure_reason: '=SUM(1)',
          amount_paise: 500,
        }),
      );
      expect((await get('&kind=school&status=pending')).body.meta.total).toBe(
        2,
      );
      expect((await get(`&q=ord-${tag}-6`)).body.data).toHaveLength(1);
      expect((await get(`&q=ps-${tag}-student`)).body.data).toHaveLength(1);
      expect((await get(`&from=${today}&to=${today}`)).body.meta.total).toBe(5);
      await http()
        .get(`/api/v1/super/payments/transactions?status=bogus`)
        .set(as('accounts'))
        .expect(422);
    });

    it('exports the same rows as formula-safe CSV', async () => {
      const res = await http()
        .get(
          `/api/v1/super/payments/transactions.csv?gateway=${GW}&status=failed`,
        )
        .set(as('accounts'))
        .expect(200);
      expect(res.headers['content-type']).toContain('text/csv');
      const [head, line] = res.text.trim().split('\n');
      expect(head).toBe(
        'ID,Created,Paid,Status,Kind,Name,Email,Plan,Amount,Currency,Gateway,Order,Payment,Method,"Failure reason"',
      );
      expect(line).toContain("'=SUM(1)");
      expect(line).toContain('5.00');
      expect(res.text.trim().split('\n')).toHaveLength(2);
    });
  });

  describe('roles', () => {
    const paths = [
      '/dashboard',
      '/transactions',
      '/transactions.csv',
      '/events',
    ];
    it.each(['super_admin', 'accounts'])(
      '%s may read every endpoint',
      async (who) => {
        for (const p of paths)
          await http()
            .get(`/api/v1/super/payments${p}`)
            .set(as(who))
            .expect(200);
      },
    );
    it.each(['sales', 'admin', 'content_manager', 'student'])(
      '%s may not',
      async (who) => {
        for (const p of paths)
          await http()
            .get(`/api/v1/super/payments${p}`)
            .set(as(who))
            .expect(403);
      },
    );
    it('needs a sign-in', async () => {
      await http().get('/api/v1/super/payments/dashboard').expect(401);
    });
  });

  it('cleanup purges webhook deliveries older than 180 days', async () => {
    const at = (days: number) => new Date(Date.now() - days * 86_400_000);
    const ev = (order: string, days: number) => ({
      gateway: 'razorpay',
      event: 'payment.captured',
      order_id: `order_ps${tag}-${order}`,
      signature_ok: true,
      outcome: 'applied',
      created_at: at(days),
    });
    await db.insert(payment_events).values([ev('old', 181), ev('kept', 179)]);
    await app.get(SessionCleanup).purgePaymentEvents();
    const left = await db.query.payment_events.findMany({
      where: like(payment_events.order_id, `order_ps${tag}-%`),
    });
    expect(left.map((r) => r.order_id)).toEqual([`order_ps${tag}-kept`]);
  });
});
