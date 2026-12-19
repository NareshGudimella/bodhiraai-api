import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import { and, asc, desc, eq } from 'drizzle-orm';
import type { Response } from 'express';
import {
  CurrentUser,
  Public,
  Roles,
} from '../common/decorators/auth.decorators';
import { ApiException } from '../common/http/api.exception';
import { ok } from '../common/http/api-response';
import { toModel } from '../common/http/eloquent';
import {
  forbidden,
  modelNotFound,
  phpJsonDecode,
  phpJsonEncode,
  routeId,
  sameJson,
} from '../common/http/laravel';
import { laravelValidate } from '../common/http/laravel-validator';
import { RateLimit } from '../common/decorators/rate-limit';
import { Role } from '../common/roles';
import { DB, type Db } from '../db/db';
import {
  invoices as invoicesTable,
  payments as paymentsTable,
  plans as plansTable,
  subscriptions as subscriptionsTable,
} from '../db/schema';
import type { subscriptions, users } from '../db/types';
import { StorageService } from '../storage/storage.service';
import {
  CYCLES,
  INDIVIDUAL_PLANS,
  gstOn,
  USER_MORPH,
  periodEnd,
  pricePaiseFor,
} from './billing.constants';
import { BillingService, daysRemaining, isInTrial } from './billing.service';
import { InvoiceService } from './invoice.service';
import { SignupModeService } from './signup-mode.service';
import { verifyInvoiceLink } from './invoice-link';
import {
  IndividualPayments,
  dateOnly,
  orderBps,
  totalFor,
} from './individual-payments';

type Data = Record<string, unknown>;

/** `$request->boolean($key)`: filter_var(FILTER_VALIDATE_BOOLEAN). */
const filterBool = (v: unknown) =>
  v === true ||
  v === 1 ||
  (typeof v === 'string' &&
    ['1', 'true', 'on', 'yes'].includes(v.trim().toLowerCase()));

/**
 * New endpoints for the legacy web-only B2C billing: the public pricing data
 * (Web\PricingController), the paywall (Web\PaywallController) and checkout
 * with invoices (Web\CheckoutController).
 */
@Controller()
export class CheckoutController {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly billing: BillingService,
    private readonly invoices: InvoiceService,
    private readonly individual: IndividualPayments,
    private readonly storage: StorageService,
    private readonly signupMode: SignupModeService,
  ) {}

  /** PricingController::show: active plans by audience, in sort order. */
  @Public()
  @Get('pricing')
  async pricing() {
    const active = (audience: string) =>
      this.db.query.plans.findMany({
        where: and(
          eq(plansTable.is_active, true),
          eq(plansTable.audience, audience),
        ),
        orderBy: [asc(plansTable.sort_order), asc(plansTable.id)],
      });
    const [individual, school, signupMode] = await Promise.all([
      active('individual'),
      active('school'),
      this.signupMode.mode(),
    ]);
    return ok({
      individual: individual.map((p) => toModel('plans', p)),
      school: school.map((p) => toModel('plans', p)),
      // not in legacy (2026-12-03): `trial` or `direct` (PMS), for the plan buttons.
      signup_mode: signupMode,
    });
  }

  @Roles(Role.Student)
  @Get('billing/paywall')
  async paywall(@CurrentUser() user: users) {
    const sub = await this.billing.latestSubscription(user);
    return ok({
      subscription: sub
        ? toModel('subscriptions', sub, {
            in_trial: isInTrial(sub),
            days_remaining: daysRemaining(sub),
          })
        : null,
      plans: INDIVIDUAL_PLANS,
    });
  }

  /**
   * PaywallController::checkout. In demo mode (no gateway keys) the plan is
   * activated straight away, as in legacy. Fixed legacy bug: with keys, legacy
   * also activated it without any payment. Now the choice is recorded on the
   * latest subscription (status unchanged, so no access yet) and the student
   * is sent to checkout, which activates it only after a verified payment.
   */
  @Roles(Role.Student)
  @Post('billing/paywall/checkout')
  async paywallCheckout(@CurrentUser() user: users, @Body() body: unknown) {
    const data = await laravelValidate(this.db, body, {
      plan: ['required', `in:${Object.keys(INDIVIDUAL_PLANS).join(',')}`],
      cycle: ['required', `in:${CYCLES.join(',')}`],
    });
    const key = data.plan as string;
    const cycle = data.cycle as 'monthly' | 'yearly';
    const plan = INDIVIDUAL_PLANS[key];
    const gateway = await this.billing.gateway();
    const now = new Date();

    if (await this.billing.liveBilling()) {
      const chosen = await this.selectPlan(user, key, cycle, now);
      return ok(
        {
          checkout: {
            subscription_id: Number(chosen.id),
            subscription_public_id: chosen.public_id, // not in legacy
            cycle,
          },
        },
        `Complete your payment to activate ${plan.name} (${cycle}).`,
      );
    }

    // security: not in legacy: no payment is taken here, so production refuses unless the panel allows demo checkout.
    await this.billing.assertDemoBilling();
    // not in legacy (2026-12-06): GST at the individual rate, and an invoice, as on the other paid paths.
    const planRow = await this.db.query.plans.findFirst({
      where: eq(plansTable.key, key),
      orderBy: [asc(plansTable.id)],
    });
    const base = planRow ? pricePaiseFor(planRow, cycle) : plan[cycle] * 100;
    const bps = await this.billing.gstBps('individual');
    const tax = gstOn(base, bps);
    const [sub] = await this.db
      .insert(subscriptionsTable)
      .values({
        subscribable_type: USER_MORPH,
        subscribable_id: user.id,
        plan: key,
        status: 'active',
        trial_ends_at: null,
        current_period_start: dateOnly(now),
        current_period_end: dateOnly(periodEnd(cycle, now)),
        meta: phpJsonEncode({
          cycle,
          demo: !gateway.isConfigured(),
          gateway: gateway.name(),
          amount_paise: plan[cycle] * 100,
        }),
        created_at: now,
        updated_at: now,
      })
      .returning();

    // not in legacy (2026-12-05): demo activations are on the payment status dashboard too.
    const paymentId = await this.individual.recordPaid(sub, key, base + tax, {
      gateway: 'demo',
      orderId: null,
      paymentId: null,
      tax: { bps, paise: tax },
    });
    if (planRow)
      await this.invoices.markPaid(
        await this.invoices.issue(sub, planRow, cycle, user, bps),
        paymentId,
      );
    let msg = `✅ ${plan.name} (${cycle}) active.`;
    if (!gateway.isConfigured()) {
      msg +=
        ' (Demo mode — set RAZORPAY_KEY_ID / STRIPE_SECRET in .env for real payments.)';
    }
    return ok(toModel('subscriptions', sub), msg);
  }

  /** CheckoutController::show: the order summary for a subscription's selected plan. */
  @Roles(Role.Student)
  @Get('billing/checkout/:subscription')
  async checkout(
    @CurrentUser() user: users,
    @Param('subscription') raw: string,
    @Query('cycle') cycleParam: unknown,
  ) {
    const sub = await this.ownSubscription(user, raw);
    const meta = phpJsonDecode(sub.meta ?? 'null') as Data | null;
    const cycle =
      typeof cycleParam === 'string' && CYCLES.includes(cycleParam)
        ? cycleParam
        : ((meta?.cycle as string | undefined) ?? 'monthly');

    const plan = await this.individual.planFor(sub);
    if (!plan) {
      // Legacy redirects to /pricing with this error.
      throw new ApiException(
        'No plan selected — please pick one from pricing.',
        422,
        'no_plan',
      );
    }

    const amount = pricePaiseFor(plan, cycle);
    // not in legacy (2026-12-05): the GST rate is set in Web Studio → Billing.
    const bps = await this.billing.gstBps('individual');
    const tax = gstOn(amount, bps);
    const gateway = await this.billing.razorpay();
    const configured = gateway.isConfigured();
    if (!configured) await this.billing.assertDemoBilling(); // security: not in legacy
    const orderId = configured
      ? await this.pendingOrder(sub, plan.key, cycle, amount + tax, bps)
      : null;
    return ok({
      subscription: toModel('subscriptions', sub),
      plan: toModel('plans', plan),
      cycle,
      amount_paise: amount,
      tax_paise: tax,
      total_paise: amount + tax,
      tax_rate_pct: bps / 100,
      gateway: gateway.name(),
      demo_mode: !configured,
      // The public key the Razorpay checkout script needs (legacy prints it in the page).
      key_id: configured ? gateway.keyId() : null,
      // The server-side order the payment must be for (null in demo mode).
      order_id: orderId,
    });
  }

  /**
   * CheckoutController::complete: activates the subscription, then issues and
   * pays the invoice (PDF + email). Fixed legacy bug: legacy accepted any
   * Razorpay ids (or none). With Razorpay keys, the payment must now be for
   * the order checkout created (same cycle and total) and carry a valid
   * signature; each order pays once. Demo mode is unchanged.
   */
  @Roles(Role.Student)
  @Post('billing/checkout/:subscription/complete')
  @HttpCode(200)
  async complete(
    @CurrentUser() user: users,
    @Param('subscription') raw: string,
    @Body() body: unknown,
  ) {
    const sub = await this.ownSubscription(user, raw);
    const data = await laravelValidate(this.db, body, {
      cycle: ['required', `in:${CYCLES.join(',')}`],
      // Sent by the Razorpay JS handler. Optional in demo mode.
      razorpay_payment_id: ['nullable', 'string', 'max:255'],
      razorpay_order_id: ['nullable', 'string', 'max:255'],
      razorpay_signature: ['nullable', 'string', 'max:255'],
    });

    const plan = await this.individual.planFor(sub);
    if (!plan) {
      throw new ApiException('No plan attached to this subscription.', 422);
    }

    // not in legacy (2026-12-05): the webhook may have completed this order already (the student
    // paid, Razorpay told us first). The browser's own, correctly signed completion then shows the
    // same invoice instead of "could not be verified"; nothing is activated twice.
    const done = await this.alreadyPaid(user, data);
    if (done)
      return ok(
        toModel('invoices', done),
        `Payment successful · Invoice ${done.number} emailed.`,
      );

    const cycle = data.cycle as string;
    const input = (body && typeof body === 'object' ? body : {}) as Data;
    const decoded = phpJsonDecode(sub.meta ?? 'null');
    const previous = (
      decoded && typeof decoded === 'object' ? decoded : {}
    ) as Data;
    // The rate the order was created with; demo mode has no order: today's rate.
    const razorpayOn = (await this.billing.razorpay()).isConfigured();
    const bps = razorpayOn
      ? orderBps(previous)
      : await this.billing.gstBps('individual');
    const verified = await this.verifyPayment(
      previous,
      cycle,
      totalFor(plan, cycle, bps),
      data,
    );
    const invoice = await this.individual.activate(sub, plan, cycle, user, {
      verified,
      demo: 'demo' in input ? filterBool(input.demo) : true,
      data,
      bps,
    });
    return ok(
      toModel('invoices', invoice),
      `Payment successful · Invoice ${invoice.number} emailed.`,
    );
  }

  /** The invoice of an order of this student that is already paid, when Razorpay's signature for it checks out. */
  private async alreadyPaid(user: users, data: Data) {
    const orderId = data.razorpay_order_id;
    const paymentId = data.razorpay_payment_id;
    const signature = data.razorpay_signature;
    if (
      typeof orderId !== 'string' ||
      typeof paymentId !== 'string' ||
      typeof signature !== 'string'
    )
      return null;
    const razorpay = await this.billing.razorpay();
    if (
      !razorpay.isConfigured() ||
      !razorpay.verifyPaymentSignature(orderId, paymentId, signature)
    )
      return null;
    const paid = await this.db.query.payments.findFirst({
      where: and(
        eq(paymentsTable.gateway_order_id, orderId),
        eq(paymentsTable.user_id, user.id),
        eq(paymentsTable.status, 'paid'),
      ),
    });
    if (!paid) return null;
    return (
      (await this.db.query.invoices.findFirst({
        where: and(
          eq(invoicesTable.payment_id, paid.id),
          eq(invoicesTable.user_id, user.id),
        ),
      })) ?? null
    );
  }

  /** The student's own invoices, newest first. Not in legacy (it only links single invoices); used by the mobile app. */
  @Roles(Role.Student)
  @Get('billing/invoices')
  async invoiceList(@CurrentUser() user: users) {
    const rows = await this.db.query.invoices.findMany({
      where: eq(invoicesTable.user_id, user.id),
      orderBy: [desc(invoicesTable.id)],
    });
    return ok(rows.map((r) => toModel('invoices', r)));
  }

  /**
   * not in legacy (2026-12-05): the invoice PDF by a signed, time-limited link
   * (invoice-link.ts), for the WhatsApp message. Any failure is the same 404.
   */
  @Public()
  @Get('public/invoices/:public/pdf')
  @RateLimit(30)
  async publicPdf(
    @Param('public') publicId: string,
    @Query('exp') exp: unknown,
    @Query('sig') sig: unknown,
    @Res() res: Response,
  ) {
    const invoice = verifyInvoiceLink(publicId, exp, sig)
      ? await this.db.query.invoices.findFirst({
          where: and(
            eq(invoicesTable.public_id, publicId),
            eq(invoicesTable.status, 'paid'),
          ),
        })
      : null;
    const bytes = invoice ? await this.invoices.pdfBytes(invoice) : null;
    if (!invoice || !bytes)
      throw new ApiException('This link is invalid or has expired.', 404);
    res
      .status(200)
      .type('application/pdf')
      .attachment(`${invoice.number}.pdf`)
      .setHeader('Cache-Control', 'private, no-store')
      .send(bytes);
  }

  /** CheckoutController::success: the paid invoice. */
  @Roles(Role.Student)
  @Get('billing/invoices/:invoice')
  async invoice(@CurrentUser() user: users, @Param('invoice') raw: string) {
    return ok(toModel('invoices', await this.ownInvoice(user, raw)));
  }

  /** CheckoutController::downloadInvoice. */
  @Roles(Role.Student)
  @Get('billing/invoices/:invoice/download')
  async download(
    @CurrentUser() user: users,
    @Param('invoice') raw: string,
    @Res() res: Response,
  ) {
    let invoice = await this.ownInvoice(user, raw);
    // not in legacy: a paid invoice whose `invoice` job hasn't run yet gets
    // its PDF now (the job then skips it).
    if (!invoice.pdf_path && invoice.status === 'paid')
      invoice = await this.invoices.generatePdf(invoice);
    const bytes = invoice.pdf_path
      ? await this.storage.getPrivate(invoice.pdf_path)
      : null;
    if (!bytes) throw new ApiException('Invoice not generated yet.', 404);
    res
      .status(200)
      .type(
        invoice.pdf_path!.endsWith('.html') ? 'text/html' : 'application/pdf',
      )
      .attachment(`${invoice.number}.pdf`)
      .send(bytes);
  }

  /**
   * Throws unless this completion may activate the plan. Returns true for a
   * verified Razorpay payment, false in demo mode (no gateway keys at all).
   */
  private async verifyPayment(
    meta: Data,
    cycle: string,
    totalPaise: number,
    data: Data,
  ) {
    const razorpay = await this.billing.razorpay();
    if (!razorpay.isConfigured()) {
      if (await this.billing.liveBilling()) {
        throw new ApiException(
          'Online payment is not available right now.',
          422,
          'payment_unavailable',
        );
      }
      // security: not in legacy: demo completion (no payment) needs allow_demo in production.
      await this.billing.assertDemoBilling();
      return false;
    }
    const orderId = data.razorpay_order_id;
    const paymentId = data.razorpay_payment_id;
    const signature = data.razorpay_signature;
    const ok =
      typeof orderId === 'string' &&
      typeof paymentId === 'string' &&
      typeof signature === 'string' &&
      orderId === meta.pending_order_id &&
      cycle === meta.pending_cycle &&
      totalPaise === meta.pending_amount_paise &&
      razorpay.verifyPaymentSignature(orderId, paymentId, signature);
    if (!ok) {
      // not in legacy (2026-12-05): the failed attempt shows on the payment status dashboard.
      // Only this checkout's own order: a posted order id must not fail someone else's.
      if (typeof meta.pending_order_id === 'string')
        await this.individual.fail(
          meta.pending_order_id,
          'Payment could not be verified (signature mismatch)',
        );
      throw new ApiException(
        'Payment could not be verified.',
        422,
        'payment_unverified',
      );
    }
    return true;
  }

  /**
   * The Razorpay order for this checkout, created server-side so the amount
   * can't be changed in the browser. Reused while the cycle and total match.
   */
  private async pendingOrder(
    sub: subscriptions,
    planKey: string,
    cycle: string,
    totalPaise: number,
    bps: number,
  ) {
    const decoded = phpJsonDecode(sub.meta ?? 'null');
    const meta = (
      decoded && typeof decoded === 'object' ? decoded : {}
    ) as Data;
    if (
      typeof meta.pending_order_id === 'string' &&
      meta.pending_cycle === cycle &&
      meta.pending_amount_paise === totalPaise &&
      orderBps(meta) === bps
    ) {
      // not in legacy (2026-12-05): orders from before the ledger get their row now.
      await this.individual.recordOrder(
        sub,
        planKey,
        meta.pending_order_id,
        totalPaise,
      );
      return meta.pending_order_id;
    }
    const order = await (
      await this.billing.razorpay()
    ).createOrder(totalPaise, `bdh-sub-${sub.id}`, {
      subscription_id: String(sub.id),
      cycle,
    });
    await this.db
      .update(subscriptionsTable)
      .set({
        meta: phpJsonEncode({
          ...meta,
          pending_order_id: order.id,
          pending_cycle: cycle,
          pending_amount_paise: totalPaise,
          pending_tax_bps: bps, // not in legacy (2026-12-05): kept for verify and the invoice
        }),
        updated_at: new Date(),
      })
      .where(eq(subscriptionsTable.id, sub.id));
    // not in legacy (2026-12-05): the order is a pending payment until it is verified or fails.
    await this.individual.recordOrder(sub, planKey, order.id, totalPaise);
    return order.id;
  }

  /**
   * Paywall choice with live billing: remember the plan on the latest
   * subscription for checkout (as sign-up does), without granting access.
   * A student with no subscription gets an `incomplete` one.
   */
  private async selectPlan(user: users, key: string, cycle: string, now: Date) {
    const latest = await this.billing.latestSubscription(user);
    if (!latest) {
      const [created] = await this.db
        .insert(subscriptionsTable)
        .values({
          subscribable_type: USER_MORPH,
          subscribable_id: user.id,
          plan: key,
          status: 'incomplete',
          trial_ends_at: null,
          meta: phpJsonEncode({ cycle, selected_plan: key }),
          created_at: now,
          updated_at: now,
        })
        .returning();
      return created;
    }
    const decoded = phpJsonDecode(latest.meta ?? 'null');
    const meta = phpJsonEncode({
      ...(decoded && typeof decoded === 'object' ? decoded : {}),
      cycle,
      selected_plan: key,
    });
    if (!sameJson(latest.meta, meta)) {
      await this.db
        .update(subscriptionsTable)
        .set({ meta, updated_at: now })
        .where(eq(subscriptionsTable.id, latest.id));
    }
    return latest;
  }

  /** Route binding plus CheckoutController::guard (403 unless it's the user's own). */
  private async ownSubscription(user: users, raw: string) {
    const id = routeId(raw, 'Subscription');
    const sub = await this.db.query.subscriptions.findFirst({
      where: eq(subscriptionsTable.id, id),
    });
    if (!sub) throw modelNotFound('Subscription', id);
    if (
      sub.subscribable_type !== USER_MORPH ||
      sub.subscribable_id !== user.id
    ) {
      throw new ApiException('Not your subscription.', 403);
    }
    return sub;
  }

  /** Route binding plus guardInvoice. security: not in legacy: fixes a legacy bug, an invoice without a user was open to any student; now refused. */
  private async ownInvoice(user: users, raw: string) {
    const id = routeId(raw, 'Invoice');
    const invoice = await this.db.query.invoices.findFirst({
      where: eq(invoicesTable.id, id),
    });
    if (!invoice) throw modelNotFound('Invoice', id);
    if (invoice.user_id !== user.id) throw forbidden();
    return invoice;
  }
}
