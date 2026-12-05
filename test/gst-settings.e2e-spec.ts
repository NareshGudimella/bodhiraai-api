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
import { InvoiceService } from '../src/billing/invoice.service';
import { loadEnv } from '../src/config/env';
import { DB, type Db } from '../src/db/db';
import {
  invoices,
  notifications,
  payments,
  personal_access_tokens,
  plans,
  schools,
  site_settings,
  subscriptions,
  users,
} from '../src/db/schema';
import { stubIntegrations } from './integrations';

loadEnv();

jest.setTimeout(60_000);

const tag = randomBytes(3).toString('hex');
const KEY = 'e2e-key-secret';
const HOOK = 'e2e-hook-secret';
const hmac = (data: string, secret: string) =>
  createHmac('sha256', secret).update(data).digest('hex');

/** not in legacy (2026-12-05): GST rates set in Web Studio → Billing. Removes its own rows and restores the settings. */
describe('Configurable GST (e2e)', () => {
  let app: NestExpressApplication;
  let db: Db;
  let schoolId: bigint;
  let subId: bigint;
  let base: number; // individual_basic monthly, paise
  let billingRows: (typeof site_settings.$inferSelect)[];
  const orders: { amount: number }[] = [];
  const ids: Record<string, bigint> = {};
  const t: Record<string, string> = {};
  const email = (k: string) => `gst-${tag}-${k}@bodhira.test`;
  const as = (who: string) => ({ Authorization: `Bearer ${t[who]}` });
  const http = () => request(app.getHttpServer());
  const setGst = (body: object, who = 'super_admin') =>
    http().post('/api/v1/cms/settings/billing').set(as(who)).send(body);

  beforeAll(async () => {
    let n = 0;
    jest.spyOn(global, 'fetch').mockImplementation((url, init) => {
      if (url !== 'https://api.razorpay.com/v1/orders')
        throw new Error('unexpected fetch');
      orders.push(JSON.parse(init?.body as string) as { amount: number });
      return Promise.resolve(
        new Response(JSON.stringify({ id: `order_gst${tag}${++n}` })),
      );
    });
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = configureApp(
      moduleRef.createNestApplication<NestExpressApplication>(),
    );
    await app.init();
    stubIntegrations(app).set('payments', {
      gateway: 'razorpay',
      razorpay_key_id: 'rzp_test_e2e',
      razorpay_key_secret: KEY,
      razorpay_webhook_secret: HOOK,
    });
    // Delivery is covered elsewhere; here only the amounts matter.
    jest.spyOn(app.get(InvoiceService), 'deliver').mockResolvedValue(undefined);
    db = app.get<Db>(DB);
    billingRows = await db.query.site_settings.findMany({
      where: eq(site_settings.group, 'billing'),
    });
    await db
      .delete(site_settings)
      .where(
        and(
          eq(site_settings.group, 'billing'),
          like(site_settings.key, 'gst_%'),
        ),
      );
    const plan = (await db.query.plans.findFirst({
      where: eq(plans.key, 'individual_basic'),
    }))!;
    base = plan.monthly_price * 100;
    const tokens = app.get(TokenService);
    const now = new Date();
    const [school] = await db
      .insert(schools)
      .values({
        name: `GST School ${tag}`,
        slug: `gst-${tag}`,
        code: `GST${tag}`.toUpperCase(),
        email: email('school'),
        created_at: now,
        updated_at: now,
      })
      .returning();
    schoolId = school.id;
    for (const [k, role, extra] of [
      ['super_admin', 'super_admin', {}],
      ['accounts', 'accounts', {}],
      ['cms_manager', 'cms_manager', {}],
      ['admin', 'admin', { school_id: schoolId }],
      ['student', 'student', {}],
    ] as const) {
      const [u] = await db
        .insert(users)
        .values({
          name: `GST ${k}`,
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
    }
    const [s] = await db
      .insert(subscriptions)
      .values({
        subscribable_type: USER_MORPH,
        subscribable_id: ids.student,
        plan: 'individual_basic',
        status: 'incomplete',
        created_at: now,
        updated_at: now,
      })
      .returning();
    subId = s.id;
  });

  afterAll(async () => {
    if (db) {
      const uids = Object.values(ids);
      await db
        .delete(invoices)
        .where(
          or(
            eq(invoices.school_id, schoolId),
            uids.length ? inArray(invoices.user_id, uids) : undefined,
          ),
        );
      await db
        .delete(payments)
        .where(
          or(
            eq(payments.school_id, schoolId),
            uids.length ? inArray(payments.user_id, uids) : undefined,
          ),
        );
      if (uids.length) {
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
      await db.delete(site_settings).where(eq(site_settings.group, 'billing'));
      if (billingRows.length)
        await db.insert(site_settings).values(billingRows);
    }
    await app?.close();
    jest.restoreAllMocks();
  });

  describe('the settings', () => {
    it('super admin and accounts may set them; whole percent 0–40 only', async () => {
      for (const bad of ['41', '-1', '12.5', 'abc']) {
        const res = await setGst({ gst_school_pct: bad }).expect(422);
        expect(res.body.errors.gst_school_pct).toBeDefined();
      }
      await setGst({ gst_individual_pct: '5' }, 'accounts').expect(201);
      await setGst({ gst_school_pct: '0' }, 'cms_manager').expect(403);
    });
  });

  describe('student checkout', () => {
    it('defaults to 18 % while unset', async () => {
      await setGst({ gst_individual_pct: '' }).expect(201);
      const res = await http()
        .get(`/api/v1/billing/checkout/${subId}?cycle=monthly`)
        .set(as('student'))
        .expect(200);
      expect(res.body.data.tax_rate_pct).toBe(18);
      expect(res.body.data.tax_paise).toBe(Math.round(base * 0.18));
    });

    it('charges the set rate, and keeps it for the order when the rate changes', async () => {
      await setGst({ gst_individual_pct: '5' }).expect(201);
      const res = await http()
        .get(`/api/v1/billing/checkout/${subId}?cycle=monthly`)
        .set(as('student'))
        .expect(200);
      const tax = Math.round(base * 0.05);
      expect(res.body.data).toMatchObject({
        tax_rate_pct: 5,
        tax_paise: tax,
        total_paise: base + tax,
      });
      expect(orders.at(-1)!.amount).toBe(base + tax);
      const orderId = res.body.data.order_id as string;

      await setGst({ gst_individual_pct: '12' }).expect(201);
      const payId = `pay_gst${tag}1`;
      const done = await http()
        .post(`/api/v1/billing/checkout/${subId}/complete`)
        .set(as('student'))
        .send({
          cycle: 'monthly',
          razorpay_order_id: orderId,
          razorpay_payment_id: payId,
          razorpay_signature: hmac(`${orderId}|${payId}`, KEY),
        })
        .expect(200);
      expect(done.body.data).toMatchObject({
        amount_paise: base,
        tax_rate_bps: 500,
        tax_paise: tax,
        total_paise: base + tax,
      });
    });
  });

  describe('school checkout', () => {
    it('is 0 % by default, then adds the set rate to the order and the invoice', async () => {
      const page = await http()
        .get('/api/v1/admin/billing')
        .set(as('admin'))
        .expect(200);
      expect(page.body.data.gst_rate_pct).toBe(0);

      await setGst({ gst_school_pct: '18' }).expect(201);
      const res = await http()
        .post('/api/v1/admin/billing/checkout')
        .set(as('admin'))
        .send({ plan: 'starter' })
        .expect(201);
      const total = 999900 + 179982;
      expect(res.body.data.amount_paise).toBe(total);
      expect(orders.at(-1)!.amount).toBe(total);

      const orderId = res.body.data.order_id as string;
      const raw = JSON.stringify({
        event: 'payment.captured',
        payload: {
          payment: {
            entity: {
              id: `pay_gst${tag}2`,
              order_id: orderId,
              amount: total,
            },
          },
        },
      });
      await http()
        .post('/webhooks/razorpay')
        .set('Content-Type', 'application/json')
        .set('X-Razorpay-Signature', hmac(raw, HOOK))
        .send(raw)
        .expect(200);
      const p = (await db.query.payments.findFirst({
        where: eq(payments.gateway_order_id, orderId),
      }))!;
      expect(p).toMatchObject({
        status: 'paid',
        tax_rate_bps: 1800,
        tax_paise: 179982n,
      });
      const inv = (await db.query.invoices.findFirst({
        where: eq(invoices.payment_id, p.id),
      }))!;
      expect(inv).toMatchObject({
        amount_paise: 999900n,
        tax_rate_bps: 1800,
        tax_paise: 179982n,
        total_paise: BigInt(total),
      });
    });
  });
});
