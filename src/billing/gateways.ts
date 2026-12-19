import { schoolPeriod, type SchoolCycle } from './school-period';
import { limitsForChange } from './plan-limits';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { and, asc, eq, isNull, ne } from 'drizzle-orm';
import { ApiException } from '../common/http/api.exception';
import { dirtyFields } from '../common/http/eloquent';
import { phpJsonDecode, phpJsonEncode, sameJson } from '../common/http/laravel';
import type { Db } from '../db/db';
import {
  payments as paymentsTable,
  schools as schoolsTable,
} from '../db/schema';
import type { payments, schools } from '../db/types';
import type { PaymentsConfig } from '../integrations/integrations';
import { strRandom } from '../storage/laravel-str';

type Event = Record<string, unknown>;

/**
 * Laravel env() as a string, like the legacy `(string) env('X')`: unset is '',
 * and the literals true/false/empty/null map to '1' / '' / '' / ''.
 */
export function envString(name: string): string {
  const raw = process.env[name];
  if (raw === undefined) return '';
  const literal = raw.toLowerCase().replace(/^\((.*)\)$/, '$1');
  if (literal === 'true') return '1';
  if (['false', 'empty', 'null'].includes(literal)) return '';
  return raw;
}

/**
 * security: not in legacy. Demo billing (plans activate with no payment when
 * no gateway is configured under Integrations → Payments) is off in production
 * unless "Allow demo checkout in production" (`allow_demo`) is on in the panel.
 */
export const demoBillingAllowed = (cfg: Pick<PaymentsConfig, 'allow_demo'>) =>
  process.env.NODE_ENV !== 'production' || cfg.allow_demo === true;

/** 503 when a request would need demo billing and it isn't allowed. */
export function assertDemoBilling(cfg: Pick<PaymentsConfig, 'allow_demo'>) {
  if (!demoBillingAllowed(cfg)) {
    throw new ApiException(
      'Online payment is not available right now.',
      503,
      'payment_unavailable',
    );
  }
}

/** `$a[k1][k2]…` with PHP's `??` semantics: null when any step is missing. */
export function dig(value: unknown, ...path: string[]): unknown {
  let v = value;
  for (const k of path) {
    if (!v || typeof v !== 'object') return null;
    v = (v as Record<string, unknown>)[k];
    if (v === undefined) return null;
  }
  return v;
}

/** hash_equals(): constant-time, and false for different lengths. */
function hashEquals(known: string, user: string) {
  const a = Buffer.from(known);
  const b = Buffer.from(user);
  return a.length === b.length && timingSafeEqual(a, b);
}

const hmac = (data: string, secret: string) =>
  createHmac('sha256', secret).update(data).digest('hex');

/** A decoded JSON scalar as the string legacy stored for it (non-scalars as JSON). */
const scalarString = (v: unknown): string =>
  typeof v === 'string'
    ? v
    : typeof v === 'number' || typeof v === 'boolean'
      ? String(v)
      : JSON.stringify(v);

/** PHP falsiness (`! $v`, `empty($v)`). */
const falsy = (v: unknown) =>
  v === null ||
  v === undefined ||
  v === false ||
  v === 0 ||
  v === '' ||
  v === '0' ||
  (Array.isArray(v) && !v.length);

/** not in legacy (2026-12-05): the payment method (card, upi, ...) a Razorpay payload names. */
const methodOf = (event: Event) => {
  const m = dig(event, 'payload', 'payment', 'entity', 'method');
  return typeof m === 'string' && m ? m.slice(0, 30) : null;
};

/** `json_decode($payload, true) ?: []`. */
function decodeOrEmpty(payload: string): unknown {
  const v = phpJsonDecode(payload);
  return falsy(v) ? [] : v;
}

/** not in legacy (2026-12-05): the GST inside a school payment's amount. */
export type GstPart = { rate_bps: number; paise: number };
const NO_GST: GstPart = { rate_bps: 0, paise: 0 };

export interface CheckoutPayload {
  gateway: string;
  demo?: true;
  key_id?: string;
  payment_id: bigint;
  order_id?: string;
  session_id?: string;
  checkout_url?: string | null;
  amount_paise: number;
  currency: string;
}

/** Payment rows and the school plan they pay for (shared by both gateways). */
abstract class Gateway {
  protected readonly logger = new Logger('Billing');

  /**
   * not in legacy (2026-11-25): keys come from Integrations → Payments (read
   * once per request by BillingService), not the environment. Gateway `none`
   * leaves both gateways unconfigured (demo mode); webhook secrets still verify.
   */
  constructor(
    protected readonly db: Db,
    protected readonly cfg: PaymentsConfig,
  ) {}

  abstract name(): string;
  abstract isConfigured(): boolean;
  abstract verifyWebhook(payload: string, signature: string): Event;
  abstract applyEvent(
    event: Event,
  ): Promise<(payments & { just_failed?: true }) | null>;

  /** Payment::create([... 'status' => 'pending']). */
  protected async pendingPayment(
    school: schools,
    plan: string,
    amountPaise: number,
    currency: string,
    tax: GstPart,
    cycle: SchoolCycle,
  ) {
    const now = new Date();
    const [row] = await this.db
      .insert(paymentsTable)
      .values({
        school_id: school.id,
        gateway: this.name(),
        plan,
        amount_paise: BigInt(amountPaise),
        currency,
        cycle,
        status: 'pending',
        tax_rate_bps: tax.rate_bps,
        tax_paise: BigInt(tax.paise),
        created_at: now,
        updated_at: now,
      })
      .returning();
    return row;
  }

  /** `$payment->gateway_order_id = $id; $payment->save();` */
  protected async setOrderId(payment: payments, orderId: string) {
    const changed = dirtyFields(payment, { gateway_order_id: orderId });
    if (!Object.keys(changed).length) return;
    await this.db
      .update(paymentsTable)
      .set({ ...changed, updated_at: new Date() })
      .where(eq(paymentsTable.id, payment.id));
  }

  /**
   * The paid branch of applyEvent: the payment covers its cycle (schoolPeriod) and the
   * school moves to its plan. Both saves write only changed columns.
   */
  protected async markPaid(
    payment: payments,
    gatewayPaymentId: unknown,
    event: Event,
  ) {
    const school =
      payment.school_id === null
        ? null
        : await this.db.query.schools.findFirst({
            where: eq(schoolsTable.id, payment.school_id),
          });
    const period = schoolPeriod(
      school,
      payment.plan,
      payment.cycle === 'yearly' ? 'yearly' : 'monthly',
    );
    const fields = {
      gateway_payment_id:
        gatewayPaymentId === null ? null : scalarString(gatewayPaymentId),
      status: 'paid',
      period_start: period.start,
      period_end: period.end,
    };
    const meta = phpJsonEncode(event);
    const changed: Record<string, unknown> = dirtyFields(payment, fields);
    if (!sameJson(payment.meta, meta)) changed.meta = meta;
    const now = new Date();
    // not in legacy (2026-12-05): the payment status dashboard's ledger fields.
    changed.paid_at = now;
    changed.failure_reason = null;
    const method = methodOf(event);
    if (method) changed.method = method;
    // security: not in legacy: a payment is applied once. The pending → paid
    // switch is one conditional UPDATE, so a re-sent `payment.captured`, the
    // `order.paid` that follows it, or two parallel deliveries can't extend
    // the school's plan again.
    if (payment.status === 'paid') {
      // not in legacy (2026-12-06): the student's browser completed it first (no method then); keep how it was paid.
      if (method && !payment.method) {
        await this.db
          .update(paymentsTable)
          .set({ method, updated_at: now })
          .where(
            and(eq(paymentsTable.id, payment.id), isNull(paymentsTable.method)),
          );
        return { ...payment, method };
      }
      return payment;
    }
    const [claimed] = await this.db
      .update(paymentsTable)
      .set({ ...changed, status: 'paid', updated_at: now })
      .where(
        and(eq(paymentsTable.id, payment.id), ne(paymentsTable.status, 'paid')),
      )
      .returning({ id: paymentsTable.id });
    if (!claimed) {
      this.logger.log(`Payment ${payment.id} already applied; event ignored`);
      return payment;
    }
    // not in legacy (2026-12-05): an individual payment activates its subscription in the webhook controller.
    if (payment.school_id !== null && payment.kind !== 'individual') {
      await this.activateSchool(
        payment.school_id,
        payment.plan,
        fields.period_end,
      );
    }
    const fresh = await this.db.query.payments.findFirst({
      where: eq(paymentsTable.id, payment.id),
    });
    if (!fresh) throw new Error('No payments found');
    return fresh;
  }

  /** `$payment->school?->update([...])` (soft-deleted schools are skipped). */
  protected async activateSchool(
    schoolId: bigint,
    plan: string,
    expires: Date,
  ) {
    const school = await this.db.query.schools.findFirst({
      where: and(
        eq(schoolsTable.id, schoolId),
        isNull(schoolsTable.deleted_at),
      ),
      orderBy: [asc(schoolsTable.id)],
    });
    if (!school) return;
    const changed = dirtyFields(school, {
      plan,
      plan_expires_at: expires,
      status: 'active',
      payment_due: false, // not in legacy (2026-12-19)
      ...(await limitsForChange(this.db, school, plan)), // not in legacy (2026-12-19)
    });
    if (!Object.keys(changed).length) return;
    await this.db
      .update(schoolsTable)
      .set({ ...changed, updated_at: new Date() })
      .where(eq(schoolsTable.id, school.id));
  }

  protected async byOrderId(orderId: unknown) {
    return (
      (await this.db.query.payments.findFirst({
        where: eq(paymentsTable.gateway_order_id, scalarString(orderId)),
        orderBy: [asc(paymentsTable.id)],
      })) ?? null
    );
  }
}

export class RazorpayGateway extends Gateway {
  name() {
    return 'razorpay';
  }

  isConfigured() {
    return (
      this.cfg.gateway !== 'none' &&
      !!this.cfg.razorpay_key_id &&
      !!this.cfg.razorpay_key_secret
    );
  }

  /** The public key id the checkout script needs. */
  keyId() {
    return this.cfg.razorpay_key_id ?? '';
  }

  async createCheckout(
    school: schools,
    plan: string,
    amountPaise: number,
    currency = 'INR',
    tax: GstPart = NO_GST,
    cycle: SchoolCycle = 'monthly',
  ): Promise<CheckoutPayload> {
    if (!this.isConfigured()) assertDemoBilling(this.cfg);
    const payment = await this.pendingPayment(
      school,
      plan,
      amountPaise,
      currency,
      tax,
      cycle,
    );

    if (!this.isConfigured()) {
      // Demo mode — no real order created
      const orderId = `demo_${strRandom(12)}`;
      await this.setOrderId(payment, orderId);
      return {
        gateway: 'razorpay',
        demo: true,
        payment_id: payment.id,
        order_id: orderId,
        amount_paise: amountPaise,
        currency,
      };
    }

    const keyId = this.keyId();
    const order = await this.createOrder(
      amountPaise,
      `bdh-${payment.id}`,
      {
        school_id: String(school.id),
        plan,
        payment_id: String(payment.id),
      },
      currency,
    );
    await this.setOrderId(payment, order.id);
    return {
      gateway: 'razorpay',
      key_id: keyId,
      payment_id: payment.id,
      order_id: order.id,
      amount_paise: amountPaise,
      currency,
    };
  }

  /** POST /v1/orders: the amount is fixed here, on the server. */
  async createOrder(
    amountPaise: number,
    receipt: string,
    notes: Record<string, string>,
    currency = 'INR',
  ) {
    const auth = Buffer.from(
      `${this.keyId()}:${this.cfg.razorpay_key_secret ?? ''}`,
    ).toString('base64');
    const resp = await fetch(`${razorpayApi()}/v1/orders`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ amount: amountPaise, currency, receipt, notes }),
    });
    const body = await resp.text();
    if (!resp.ok) {
      throw new Error(`Razorpay order create failed: ${body}`);
    }
    return JSON.parse(body) as { id: string };
  }

  /**
   * The Checkout handler's signature: HMAC-SHA256 of `order_id|payment_id`
   * with the key secret. Only Razorpay can produce it for a paid order.
   */
  verifyPaymentSignature(
    orderId: string,
    paymentId: string,
    signature: string,
  ) {
    const secret = this.cfg.razorpay_key_secret ?? '';
    return (
      secret !== '' &&
      hashEquals(hmac(`${orderId}|${paymentId}`, secret), signature)
    );
  }

  verifyWebhook(payload: string, signature: string): Event {
    const secret = this.cfg.razorpay_webhook_secret ?? '';
    if (secret === '') {
      throw new Error('Razorpay webhook secret not set');
    }
    if (!hashEquals(hmac(payload, secret), signature)) {
      throw new Error('Invalid Razorpay signature');
    }
    const event = decodeOrEmpty(payload);
    if (falsy(dig(event, 'event'))) {
      throw new Error('Malformed Razorpay event');
    }
    return event as Event;
  }

  async applyEvent(event: Event) {
    const type = event.event;
    const payload = event.payload ?? [];

    if (type === 'payment.captured' || type === 'order.paid') {
      const orderId =
        dig(payload, 'payment', 'entity', 'order_id') ??
        dig(payload, 'order', 'entity', 'id');
      if (falsy(orderId)) return null;

      const payment = await this.byOrderId(orderId);
      if (!payment) return null;
      // not in legacy (2026-12-05): a student's order is paid only for its own amount.
      const paid = dig(payload, 'payment', 'entity', 'amount');
      if (
        payment.kind === 'individual' &&
        paid !== null &&
        Number(paid) !== Number(payment.amount_paise)
      )
        return null;
      return this.markPaid(
        payment,
        dig(payload, 'payment', 'entity', 'id'),
        event,
      );
    }

    if (type === 'payment.failed') {
      const orderId = dig(payload, 'payment', 'entity', 'order_id');
      if (falsy(orderId)) return null;
      const payment = await this.byOrderId(orderId);
      if (!payment) return null;
      // security: not in legacy: a late or replayed failure can't undo a paid payment.
      if (payment.status === 'paid') return payment;
      const meta = phpJsonEncode(event);
      // not in legacy (2026-12-05): why it failed, and how it was paid, for the status dashboard.
      const reason = dig(payload, 'payment', 'entity', 'error_description');
      const method = methodOf(event);
      // not in legacy (2026-12-06): only the first failure of a payment is flagged (it triggers the "payment failed" email).
      const first = payment.status !== 'failed';
      const changed: Record<string, unknown> = dirtyFields(payment, {
        status: 'failed',
        failure_reason:
          typeof reason === 'string' && reason
            ? reason.slice(0, 500)
            : 'Payment failed at the gateway',
        ...(method && { method }),
      });
      if (!sameJson(payment.meta, meta)) changed.meta = meta;
      if (Object.keys(changed).length) {
        const [done] = await this.db
          .update(paymentsTable)
          .set({ ...changed, updated_at: new Date() })
          .where(
            and(
              eq(paymentsTable.id, payment.id),
              // the transition is one conditional UPDATE, so parallel deliveries flag one
              first ? ne(paymentsTable.status, 'failed') : undefined,
              ne(paymentsTable.status, 'paid'),
            ),
          )
          .returning({ id: paymentsTable.id });
        if (first && done)
          return {
            ...payment,
            status: 'failed',
            failure_reason: String(changed.failure_reason),
            just_failed: true as const,
          };
      }
      return payment;
    }

    return null;
  }
}

export class StripeGateway extends Gateway {
  name() {
    return 'stripe';
  }

  isConfigured() {
    return this.cfg.gateway !== 'none' && !!this.cfg.stripe_secret;
  }

  async createCheckout(
    school: schools,
    plan: string,
    amountPaise: number,
    currency = 'INR',
    tax: GstPart = NO_GST,
    cycle: SchoolCycle = 'monthly',
  ): Promise<CheckoutPayload> {
    if (!this.isConfigured()) assertDemoBilling(this.cfg);
    const payment = await this.pendingPayment(
      school,
      plan,
      amountPaise,
      currency,
      tax,
      cycle,
    );

    if (!this.isConfigured()) {
      const sessionId = `demo_${strRandom(12)}`;
      await this.setOrderId(payment, sessionId);
      return {
        gateway: 'stripe',
        demo: true,
        payment_id: payment.id,
        session_id: sessionId,
        amount_paise: amountPaise,
        currency,
      };
    }

    // route('billing.success') / route('billing.cancel') live on the web app.
    const web = (process.env.WEB_URL ?? 'http://localhost:3000').replace(
      /\/$/,
      '',
    );
    const form = new URLSearchParams({
      mode: 'payment',
      'line_items[0][price_data][currency]': currency.toLowerCase(),
      'line_items[0][price_data][product_data][name]': `Bodhira ${plan} plan (${cycle})`,
      'line_items[0][price_data][unit_amount]': String(amountPaise),
      'line_items[0][quantity]': '1',
      success_url: `${web}/billing/success?payment_id=${payment.id}`,
      cancel_url: `${web}/billing/cancel?payment_id=${payment.id}`,
      'metadata[school_id]': String(school.id),
      'metadata[plan]': plan,
      'metadata[payment_id]': String(payment.id),
    });
    const resp = await fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.cfg.stripe_secret ?? ''}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: form,
    });
    const body = await resp.text();
    if (!resp.ok) {
      throw new Error(`Stripe session create failed: ${body}`);
    }
    const session = JSON.parse(body) as { id: string; url?: string };
    await this.setOrderId(payment, session.id);
    return {
      gateway: 'stripe',
      payment_id: payment.id,
      session_id: session.id,
      checkout_url: session.url ?? null,
      amount_paise: amountPaise,
      currency,
    };
  }

  verifyWebhook(payload: string, signature: string): Event {
    const secret = this.cfg.stripe_webhook_secret ?? '';
    if (secret === '') {
      throw new Error('Stripe webhook secret not set');
    }
    // Stripe signature format: t=...,v1=...
    const parts: Record<string, string> = {};
    for (const kv of signature.split(',')) {
      const trimmed = kv.trim();
      const at = trimmed.indexOf('=');
      const [k, v] =
        at < 0 ? [trimmed, ''] : [trimmed.slice(0, at), trimmed.slice(at + 1)];
      // PHP truthiness: '' and '0' don't count.
      if (k && k !== '0' && v && v !== '0') parts[k] = v;
    }
    const timestamp = parts.t;
    const v1 = parts.v1;
    if (!timestamp || !v1) {
      throw new Error('Malformed Stripe-Signature');
    }
    if (Math.abs(Math.floor(Date.now() / 1000) - phpIntval(timestamp)) > 300) {
      throw new Error('Stripe webhook timestamp drift');
    }
    if (!hashEquals(hmac(`${timestamp}.${payload}`, secret), v1)) {
      throw new Error('Invalid Stripe signature');
    }
    return decodeOrEmpty(payload) as Event;
  }

  async applyEvent(event: Event) {
    const obj = dig(event, 'data', 'object') ?? [];
    const sessionId = dig(obj, 'id');
    if (falsy(sessionId)) return null;

    if (dig(event, 'type') === 'checkout.session.completed') {
      const payment = await this.byOrderId(sessionId);
      if (!payment) return null;
      return this.markPaid(payment, dig(obj, 'payment_intent'), event);
    }

    return null;
  }
}

/** PHP (int) on a numeric-prefix string: "123abc" → 123, "abc" → 0. */
function phpIntval(s: string) {
  const m = /^\s*[+-]?\d+/.exec(s);
  return m ? Number(m[0]) : 0;
}

export type BillingGateway = RazorpayGateway | StripeGateway;

/**
 * not in legacy: the super admin's "Test" for payments: a read-only,
 * authenticated call per gateway with keys (Razorpay: list one payment;
 * Stripe: the balance). Throws on the first failure. Returns what was checked.
 */
/** RAZORPAY_API_BASE: test-only knob (a local stub); never set in production. */
const razorpayApi = () =>
  (process.env.RAZORPAY_API_BASE || 'https://api.razorpay.com').replace(
    /\/+$/,
    '',
  );

export async function testGatewayKeys(cfg: PaymentsConfig): Promise<string[]> {
  const checked: string[] = [];
  const get = async (name: string, url: string, auth: string) => {
    const res = await fetch(url, {
      headers: { Authorization: auth, Accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
    checked.push(name);
  };
  if (cfg.razorpay_key_id && cfg.razorpay_key_secret)
    await get(
      'Razorpay',
      `${razorpayApi()}/v1/payments?count=1`,
      `Basic ${Buffer.from(`${cfg.razorpay_key_id}:${cfg.razorpay_key_secret}`).toString('base64')}`,
    );
  if (cfg.stripe_secret)
    await get(
      'Stripe',
      'https://api.stripe.com/v1/balance',
      `Bearer ${cfg.stripe_secret}`,
    );
  if (!checked.length) throw new Error('No gateway keys are saved.');
  return checked;
}
