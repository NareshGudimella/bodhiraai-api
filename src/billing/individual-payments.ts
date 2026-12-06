import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, isNull, ne } from 'drizzle-orm';
import { ApiException } from '../common/http/api.exception';
import { dirtyFields } from '../common/http/eloquent';
import {
  dateString,
  phpJsonDecode,
  phpJsonEncode,
  sameJson,
} from '../common/http/laravel';
import { DB, type Db } from '../db/db';
import {
  payments as paymentsTable,
  plans as plansTable,
  subscriptions as subscriptionsTable,
  users as usersTable,
} from '../db/schema';
import type { payments, plans, subscriptions, users } from '../db/types';
import {
  TAX_RATE_BPS,
  gstOn,
  periodEnd,
  pricePaiseFor,
} from './billing.constants';
import { InvoiceService } from './invoice.service';

type Data = Record<string, unknown>;

/** `Y-m-d` date as the Date Drizzle reads back from a DATE column. */
export const dateOnly = (d: Date) => new Date(`${dateString(d)}T00:00:00Z`);

/** The order total: price plus GST (basis points), in paise. */
export const totalFor = (plan: plans, cycle: string, bps: number) => {
  const amount = pricePaiseFor(plan, cycle);
  return amount + gstOn(amount, bps);
};

/**
 * not in legacy (2026-12-05): the GST rate a pending order was created with
 * (orders from before the rate was configurable were 18 %).
 */
export const orderBps = (meta: Data) =>
  typeof meta.pending_tax_bps === 'number'
    ? meta.pending_tax_bps
    : TAX_RATE_BPS;

const metaOf = (raw: string | null) => {
  const d = phpJsonDecode(raw ?? 'null');
  return (d && typeof d === 'object' ? d : {}) as Data;
};

/**
 * not in legacy (2026-12-05): the payments ledger for individual (student)
 * checkouts, and the one place a verified individual payment activates the
 * subscription (the browser's `complete` and the Razorpay webhook both call
 * `activate`; the second caller of one order gets `payment_unverified`).
 */
@Injectable()
export class IndividualPayments {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly invoices: InvoiceService,
  ) {}

  /** CheckoutController::planFor: the selected (or current) plan; none for trials. */
  async planFor(sub: subscriptions) {
    const key =
      (metaOf(sub.meta).selected_plan as string | undefined) ?? sub.plan;
    if (!key || key === 'trial') return null;
    return (
      (await this.db.query.plans.findFirst({
        where: eq(plansTable.key, String(key)),
        orderBy: [asc(plansTable.id)],
      })) ?? null
    );
  }

  private byOrder(orderId: string) {
    return this.db.query.payments.findFirst({
      where: and(
        eq(paymentsTable.gateway_order_id, orderId),
        eq(paymentsTable.kind, 'individual'),
      ),
      orderBy: [asc(paymentsTable.id)],
    });
  }

  /** A Razorpay order was created (or reused) for this checkout: pending until paid. */
  async recordOrder(
    sub: subscriptions,
    planKey: string,
    orderId: string,
    totalPaise: number,
  ) {
    const now = new Date();
    const row = await this.byOrder(orderId);
    const fields = {
      user_id: sub.subscribable_id,
      subscription_id: sub.id,
      plan: planKey,
      amount_paise: BigInt(totalPaise),
    };
    if (!row) {
      await this.db.insert(paymentsTable).values({
        ...fields,
        kind: 'individual',
        gateway: 'razorpay',
        gateway_order_id: orderId,
        currency: 'INR',
        status: 'pending',
        created_at: now,
        updated_at: now,
      });
    } else if (row.status !== 'paid') {
      // A retry of an order whose last attempt failed is pending again.
      await this.db
        .update(paymentsTable)
        .set({
          ...fields,
          status: 'pending',
          failure_reason: null,
          updated_at: now,
        })
        .where(eq(paymentsTable.id, row.id));
    }
  }

  /** A completion for this order could not be verified. A paid row is never undone. */
  async fail(orderId: string, reason: string) {
    const set = { status: 'failed', failure_reason: reason };
    const mine = and(
      eq(paymentsTable.gateway_order_id, orderId),
      eq(paymentsTable.kind, 'individual'),
    );
    // not in legacy (2026-12-06): the first failure of a payment emails the payer (one conditional UPDATE, so once).
    const [first] = await this.db
      .update(paymentsTable)
      .set({ ...set, updated_at: new Date() })
      .where(
        and(
          mine,
          ne(paymentsTable.status, 'paid'),
          ne(paymentsTable.status, 'failed'),
        ),
      )
      .returning();
    if (first) void this.invoices.notifyPaymentFailed(first);
    else
      await this.db
        .update(paymentsTable)
        .set({ ...set, updated_at: new Date() })
        .where(and(mine, eq(paymentsTable.status, 'failed')));
  }

  /** The paid row: the order's pending one, else a new one (demo, or an order from before the ledger). */
  async recordPaid(
    sub: subscriptions,
    planKey: string,
    totalPaise: number,
    o: {
      gateway: string;
      orderId: string | null;
      paymentId: string | null;
      /** not in legacy (2026-12-06): the GST in the total, so the ledger splits it like school payments. */
      tax: { bps: number; paise: number };
    },
  ) {
    const now = new Date();
    const row = o.orderId ? await this.byOrder(o.orderId) : null;
    const fields = {
      user_id: sub.subscribable_id,
      subscription_id: sub.id,
      plan: planKey,
      amount_paise: BigInt(totalPaise),
      tax_rate_bps: o.tax.bps,
      tax_paise: BigInt(o.tax.paise),
      status: 'paid',
      failure_reason: null,
      paid_at: row?.paid_at ?? now,
      updated_at: now,
      ...(o.paymentId && { gateway_payment_id: o.paymentId }),
    };
    if (row) {
      await this.db
        .update(paymentsTable)
        .set(fields)
        .where(eq(paymentsTable.id, row.id));
      return row.id;
    }
    const [created] = await this.db
      .insert(paymentsTable)
      .values({
        ...fields,
        kind: 'individual',
        gateway: o.gateway,
        gateway_order_id: o.orderId,
        currency: 'INR',
        created_at: now,
      })
      .returning({ id: paymentsTable.id });
    return created.id;
  }

  /**
   * CheckoutController::complete after the payment checks: activates the
   * subscription, then issues and pays the invoice (PDF + email). A verified
   * payment is applied once: the update only matches while the meta read
   * with the pending order is unchanged, so of two concurrent completions one
   * gets 422 `payment_unverified` and no second invoice is issued.
   */
  async activate(
    sub: subscriptions,
    plan: plans,
    cycle: string,
    user: users,
    o: {
      verified: boolean;
      demo: boolean;
      data: Data;
      paidVia?: string;
      bps: number; // GST, as charged
    },
  ) {
    const now = new Date();
    const previous = metaOf(sub.meta);
    const total = totalFor(plan, cycle, o.bps);
    // A paid order can't be used again.
    const kept = { ...previous };
    for (const k of [
      'pending_order_id',
      'pending_cycle',
      'pending_amount_paise',
      'pending_tax_bps',
    ])
      delete kept[k];
    const meta = phpJsonEncode({
      ...(o.verified ? kept : previous),
      cycle,
      gateway: 'razorpay',
      razorpay_payment_id: o.data.razorpay_payment_id ?? null,
      razorpay_order_id: o.data.razorpay_order_id ?? null,
      paid_via:
        o.paidVia ?? (o.verified || !o.demo ? 'razorpay_handler' : 'demo'),
    });
    const changed: Data = dirtyFields(sub, {
      plan: plan.key,
      status: 'active',
      trial_ends_at: null,
      current_period_start: dateOnly(now),
      current_period_end: dateOnly(periodEnd(cycle, now)),
    });
    if (!sameJson(sub.meta, meta)) changed.meta = meta;
    if (Object.keys(changed).length) {
      // security: not in legacy: a verified payment is applied once (see above).
      const updated = await this.db
        .update(subscriptionsTable)
        .set({ ...changed, updated_at: now })
        .where(
          and(
            eq(subscriptionsTable.id, sub.id),
            o.verified
              ? sub.meta === null
                ? isNull(subscriptionsTable.meta)
                : eq(subscriptionsTable.meta, sub.meta)
              : undefined,
          ),
        )
        .returning({ id: subscriptionsTable.id });
      if (!updated.length) {
        throw new ApiException(
          'Payment could not be verified.',
          422,
          'payment_unverified',
        );
      }
    }
    const active = { ...sub, ...changed };

    const issued = await this.invoices.issue(active, plan, cycle, user, o.bps);
    const orderId = o.data.razorpay_order_id;
    const paymentId = o.data.razorpay_payment_id;
    const paymentRow = await this.recordPaid(sub, plan.key, total, {
      gateway: o.verified ? 'razorpay' : 'demo',
      orderId: o.verified && typeof orderId === 'string' ? orderId : null,
      paymentId: o.verified && typeof paymentId === 'string' ? paymentId : null,
      tax: { bps: o.bps, paise: Number(issued.tax_paise) },
    });
    return this.invoices.markPaid(issued, paymentRow);
  }

  /**
   * The Razorpay webhook says this individual order is paid: complete the
   * subscription as the browser would have (nothing to do when it already
   * did, or when the order's price has changed).
   */
  async applyWebhook(payment: payments) {
    if (
      !payment.subscription_id ||
      !payment.user_id ||
      !payment.gateway_order_id
    )
      return;
    const [sub, user] = await Promise.all([
      this.db.query.subscriptions.findFirst({
        where: eq(subscriptionsTable.id, payment.subscription_id),
      }),
      this.db.query.users.findFirst({
        where: eq(usersTable.id, payment.user_id),
      }),
    ]);
    if (!sub || !user) return;
    const meta = metaOf(sub.meta);
    if (meta.pending_order_id !== payment.gateway_order_id) return; // the browser got there first
    const plan = await this.planFor(sub);
    const cycle = String(meta.pending_cycle);
    const bps = orderBps(meta);
    if (!plan || totalFor(plan, cycle, bps) !== meta.pending_amount_paise)
      return;
    try {
      await this.activate(sub, plan, cycle, user, {
        verified: true,
        demo: false,
        paidVia: 'razorpay_webhook',
        bps,
        data: {
          razorpay_order_id: payment.gateway_order_id,
          razorpay_payment_id: payment.gateway_payment_id,
        },
      });
    } catch (e) {
      // Lost the race to the browser's completion: the plan is active either way.
      const code =
        e instanceof ApiException
          ? (e.getResponse() as { code?: string }).code
          : null;
      if (code !== 'payment_unverified') throw e;
    }
  }
}
