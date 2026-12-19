import { schoolPeriod, type SchoolCycle } from './school-period';
import { limitsForChange } from './plan-limits';
import {
  Body,
  Controller,
  Get,
  Inject,
  Logger,
  Param,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import {
  and,
  asc,
  count,
  countDistinct,
  desc,
  eq,
  inArray,
  isNull,
} from 'drizzle-orm';
import type { Response } from 'express';
import { CurrentUser, Roles } from '../common/decorators/auth.decorators';
import { Client, type ClientInfo } from '../common/decorators/client.decorator';
import { ApiException, ValidationFailed } from '../common/http/api.exception';
import { ok } from '../common/http/api-response';
import { dirtyFields, toModel } from '../common/http/eloquent';
import {
  dateString,
  forbidden,
  iso8601,
  modelNotFound,
  phpJsonEncode,
  phpRound,
  routeId,
} from '../common/http/laravel';
import { laravelValidate } from '../common/http/laravel-validator';
import { pageFrom, pageMeta } from '../common/http/paginate';
import { Role, RoleGroups } from '../common/roles';
import { DB, type Db } from '../db/db';
import { assertNotDirect } from '../common/direct-school';
import { myDesc, mySum } from '../db/helpers';
import {
  invoices as invoicesTable,
  payments as paymentsTable,
  plans as plansTable,
  schools as schoolsTable,
  users as usersTable,
} from '../db/schema';
import type { users } from '../db/types';
import { PLAN_PRICING, gstOn } from './billing.constants';
import { AuditService } from '../cms/audit.service';
import { BillingService } from './billing.service';
import { InvoiceService, deliveryState } from './invoice.service';
import { NoticeMail } from '../mail/notice-mail.service';

const PLANS = `in:${Object.keys(PLAN_PRICING).join(',')}`;

/**
 * New endpoints for the legacy web-only school billing (Web\BillingController):
 * the school admin's plan page and gateway checkout, and the super admin's
 * payment list and manual grants.
 */
@Controller()
export class SchoolBillingController {
  private readonly logger = new Logger('Billing');

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly billing: BillingService,
    private readonly invoices: InvoiceService,
    private readonly audit: AuditService,
    private readonly notices: NoticeMail,
  ) {}

  /** `$user->school` (soft-deleted schools count as none). */
  private async school(user: users) {
    return user.school_id ? this.liveSchool(user.school_id) : null;
  }

  /** A school that isn't soft-deleted, or null. */
  private async liveSchool(id: bigint) {
    return (
      (await this.db.query.schools.findFirst({
        where: and(eq(schoolsTable.id, id), isNull(schoolsTable.deleted_at)),
        orderBy: [asc(schoolsTable.id)],
      })) ?? null
    );
  }

  /** not in legacy (2026-12-19): ₹ a year per school plan, from Plans & pricing (only plans that have one). */
  private async yearlyPrices(): Promise<Record<string, number>> {
    const rows = await this.db.query.plans.findMany({
      where: eq(plansTable.audience, 'school'),
      columns: { key: true, yearly_price: true },
    });
    return Object.fromEntries(
      rows
        .map((p) => [p.key.replace(/^school_/, ''), p.yearly_price] as const)
        .filter(([k, n]) => n > 0 && k !== 'free' && k in PLAN_PRICING),
    );
  }

  /** BillingController::adminIndex. */
  @Roles(Role.Admin)
  @Get('admin/billing')
  async adminIndex(@CurrentUser() user: users) {
    const school = await this.school(user);
    const [payments, studentsUsed] = school
      ? await Promise.all([
          this.db.query.payments.findMany({
            where: eq(paymentsTable.school_id, school.id),
            orderBy: [myDesc(paymentsTable.created_at), asc(paymentsTable.id)],
            limit: 20,
          }),
          this.db.$count(
            usersTable,
            and(
              eq(usersTable.school_id, school.id),
              eq(usersTable.role, 'student'),
            ),
          ),
        ])
      : [[], 0];
    const gateway = await this.billing.gateway();
    // not in legacy (2026-12-05): each payment's invoice and whether it was emailed / sent on WhatsApp.
    const inv = payments.length
      ? await this.db.query.invoices.findMany({
          where: inArray(
            invoicesTable.payment_id,
            payments.map((p) => p.id),
          ),
        })
      : [];
    return ok({
      school: school ? toModel('schools', school) : null,
      payments: payments.map((p) => {
        const i = inv.find((x) => x.payment_id === p.id);
        return {
          ...toModel('payments', p),
          invoice: i
            ? { id: Number(i.id), number: i.number, ...deliveryState(i) }
            : null,
        };
      }),
      pricing: PLAN_PRICING,
      pricing_yearly: await this.yearlyPrices(), // not in legacy (2026-12-19)
      gst_rate_pct: (await this.billing.gstBps('school')) / 100, // not in legacy (2026-12-05)
      gateway: gateway.name(),
      configured: gateway.isConfigured(),
      students_used: studentsUsed,
    });
  }

  /** not in legacy (2026-12-05): the institution's invoices, newest first, with their delivery state. */
  @Roles(Role.Admin)
  @Get('admin/billing/invoices')
  async adminInvoices(@CurrentUser() user: users) {
    const school = await this.school(user);
    if (!school) return ok([]);
    const rows = await this.db.query.invoices.findMany({
      where: eq(invoicesTable.school_id, school.id),
      orderBy: [desc(invoicesTable.id)],
      limit: 100,
    });
    return ok(
      rows.map((i) => ({
        id: Number(i.id),
        number: i.number,
        plan_name: i.plan_name,
        cycle: i.cycle,
        total_paise: Number(i.total_paise),
        currency: i.currency,
        status: i.status,
        issued_at: iso8601(i.issued_at),
        paid_at: iso8601(i.paid_at),
        ...deliveryState(i),
      })),
    );
  }

  /** not in legacy (2026-12-05): the PDF of one of the institution's own invoices. */
  @Roles(Role.Admin)
  @Get('admin/billing/invoices/:invoice/download')
  async adminInvoiceDownload(
    @CurrentUser() user: users,
    @Param('invoice') raw: string,
    @Res() res: Response,
  ) {
    const id = routeId(raw, 'Invoice');
    const invoice = await this.db.query.invoices.findFirst({
      where: eq(invoicesTable.id, id),
    });
    if (!invoice) throw modelNotFound('Invoice', id);
    // Only an institution invoice (no student on it) of the admin's own school.
    if (
      invoice.user_id !== null ||
      !user.school_id ||
      invoice.school_id !== user.school_id
    )
      throw forbidden();
    const bytes = await this.invoices.pdfBytes(invoice);
    if (!bytes) throw new ApiException('Invoice not generated yet.', 404);
    res
      .status(200)
      .type('application/pdf')
      .attachment(`${invoice.number}.pdf`)
      .send(bytes);
  }

  /**
   * BillingController::adminCheckout: the free plan switches at once; paid
   * plans create a pending payment and the gateway order. Legacy redirects
   * back with the errors below; the API returns them as a 422.
   */
  @Roles(Role.Admin)
  @Post('admin/billing/checkout')
  async adminCheckout(@CurrentUser() user: users, @Body() body: unknown) {
    const data = await laravelValidate(this.db, body, {
      plan: ['required', PLANS],
      gateway: ['nullable', 'in:razorpay,stripe'],
      cycle: ['nullable', 'in:monthly,yearly'], // not in legacy (2026-12-19)
    });
    const school = await this.school(user);
    if (!school) {
      throw ValidationFailed.field(
        'plan',
        'Your account is not linked to a school.',
      );
    }
    assertNotDirect(school, 'be billed as a school'); // not in legacy

    const plan = data.plan as string;
    const cycle: SchoolCycle = data.cycle === 'yearly' ? 'yearly' : 'monthly';
    const amount =
      cycle === 'yearly'
        ? ((await this.yearlyPrices())[plan] ?? 0) * 100
        : this.billing.priceForPlan(plan);
    if (amount === 0 && plan !== 'free')
      throw ValidationFailed.field(
        'cycle',
        'This plan has no yearly price. Choose monthly.',
      );
    if (amount === 0 || plan === 'free') {
      // not in legacy (2026-12-19): Free is not a way around an unpaid plan.
      if (school.payment_due)
        throw ValidationFailed.field(
          'plan',
          'Pay the plan first. Contact Bodhira to move to Free.',
        );
      const changed = dirtyFields(school, { plan: 'free' });
      if (Object.keys(changed).length) {
        await this.db
          .update(schoolsTable)
          .set({ ...changed, updated_at: new Date() })
          .where(eq(schoolsTable.id, school.id));
      }
      return ok({ plan: 'free' }, 'Switched to Free plan.');
    }

    const gateway = await this.billing.gateway(
      (data.gateway as string | null) ?? null,
    );
    // not in legacy (2026-12-05): GST from Web Studio → Billing is added (0 % by default).
    const bps = await this.billing.gstBps('school');
    const tax = gstOn(amount, bps);
    try {
      return ok(
        await gateway.createCheckout(
          school,
          plan,
          amount + tax,
          'INR',
          { rate_bps: bps, paise: tax },
          cycle,
        ),
      );
    } catch (e) {
      // security: not in legacy: the gateway's error (raw response bodies, config
      // names) is logged, not returned.
      if (e instanceof ApiException) throw e;
      const msg = e instanceof Error ? e.message : String(e);
      this.logger.error(`Checkout failed: ${msg}`);
      throw ValidationFailed.field(
        'plan',
        'Checkout failed: the payment gateway is unavailable. Try again later.',
      );
    }
  }

  /** not in legacy (2026-12-05): send an invoice (email and WhatsApp) again, to every recipient. */
  @Roles(...RoleGroups.billing)
  @Post('super/invoices/:invoice/resend')
  async resendInvoice(
    @CurrentUser() user: users,
    @Client() client: ClientInfo,
    @Param('invoice') raw: string,
  ) {
    const id = routeId(raw, 'Invoice');
    const invoice = await this.db.query.invoices.findFirst({
      where: eq(invoicesTable.id, id),
    });
    if (!invoice) throw modelNotFound('Invoice', id);
    return this.resent(invoice, user, client);
  }

  /** not in legacy (2026-12-05): the same, from the payment's row (the payment status page). */
  @Roles(...RoleGroups.billing)
  @Post('super/payments/:payment/resend-invoice')
  async resendPaymentInvoice(
    @CurrentUser() user: users,
    @Client() client: ClientInfo,
    @Param('payment') raw: string,
  ) {
    const id = routeId(raw, 'Payment');
    const invoice = await this.db.query.invoices.findFirst({
      where: eq(invoicesTable.payment_id, id),
    });
    if (!invoice) throw new ApiException('This payment has no invoice.', 404);
    return this.resent(invoice, user, client);
  }

  private async resent(
    invoice: typeof invoicesTable.$inferSelect,
    user: users,
    client: ClientInfo,
  ) {
    if (invoice.status !== 'paid')
      throw new ApiException('Only a paid invoice can be sent.', 422);
    const row = await this.invoices.resend(invoice);
    // not in legacy (2026-12-06): invoice resends are audited.
    await this.audit.log(
      user,
      client,
      'invoice.resent',
      { type: 'App\\Models\\Invoice', id: row.id },
      { number: row.number, delivery_error: row.delivery_error !== null },
    );
    return ok(
      { id: Number(row.id), number: row.number, ...deliveryState(row, true) },
      row.delivery_error
        ? 'Sent again, with errors. See the delivery status.'
        : 'Invoice sent again.',
    );
  }

  /** BillingController::superIndex: every payment, newest first, 30 a page. */
  @Roles(...RoleGroups.billing)
  @Get('super/billing')
  async superIndex(
    @Query('page') rawPage: unknown,
    @Query('school_id') rawSchool?: unknown,
    @Query('status') rawStatus?: unknown,
  ) {
    const page = pageFrom(rawPage);
    // Not in legacy (2026-11-29): `?school_id=` for an institution's own payments (its page). Non-numeric is ignored.
    const school =
      typeof rawSchool === 'string' && /^\d+$/.test(rawSchool)
        ? BigInt(rawSchool)
        : null;
    // Not in legacy (2026-12-05): school payments only (students' are on /super/payments/*).
    const scope = and(
      eq(paymentsTable.kind, 'school'),
      school ? eq(paymentsTable.school_id, school) : undefined,
    );
    // Not in legacy (2026-11-29): `?status=` (the page's status tabs). Anything else is ignored.
    const status =
      typeof rawStatus === 'string' && /^[a-z_]{1,30}$/.test(rawStatus)
        ? rawStatus
        : null;
    const where = and(
      scope,
      status ? eq(paymentsTable.status, status) : undefined,
    );
    const group = (
      k: typeof paymentsTable.status | typeof paymentsTable.gateway,
    ) =>
      this.db
        .select({
          k,
          count: count(),
          amount_paise: mySum(paymentsTable.amount_paise),
        })
        .from(paymentsTable)
        .where(scope)
        .groupBy(k);
    const [total, rows, byStatus, byGateway, [{ schools }]] = await Promise.all(
      [
        this.db.$count(paymentsTable, where),
        this.db.query.payments.findMany({
          where,
          orderBy: [myDesc(paymentsTable.created_at), asc(paymentsTable.id)],
          offset: (page - 1) * 30,
          limit: 30,
          with: { schools: true },
        }),
        group(paymentsTable.status),
        group(paymentsTable.gateway),
        this.db
          .select({ schools: countDistinct(paymentsTable.school_id) })
          .from(paymentsTable)
          .where(scope),
      ],
    );
    const byKey = (g: Awaited<ReturnType<typeof group>>) =>
      Object.fromEntries(
        g.map((r) => [
          r.k,
          { count: r.count, amount_paise: r.amount_paise ?? 0 },
        ]),
      );
    return ok(
      rows.map(({ schools: school, ...p }) =>
        toModel('payments', p, {
          school:
            school && !school.deleted_at ? toModel('schools', school) : null,
        }),
      ),
      null,
      {
        ...pageMeta(page, 30, total),
        // Not in legacy (2026-11-29): totals for the page's figures (every status; `school_id` applies).
        summary: {
          by_status: byKey(byStatus),
          by_gateway: byKey(byGateway),
          schools,
        },
      },
    );
  }

  /** BillingController::manualGrant: mark a school as paid (wire transfer, comp plan). */
  @Roles(...RoleGroups.billing)
  @Post('super/billing/schools/:school/grant')
  async manualGrant(
    @CurrentUser() user: users,
    @Client() client: ClientInfo,
    @Param('school') raw: string,
    @Body() body: unknown,
  ) {
    const id = routeId(raw, 'School');
    const school = await this.liveSchool(id);
    if (!school) throw modelNotFound('School', id);
    assertNotDirect(school, 'be billed as a school'); // not in legacy

    const data = await laravelValidate(this.db, body, {
      plan: ['required', PLANS],
      days: ['required', 'integer', 'min:1', 'max:730'],
      amount_paise: ['required', 'integer', 'min:0', 'max:1000000000'],
      note: ['nullable', 'string', 'max:255'],
      max_branches: ['nullable', 'integer', 'min:1', 'max:1000'], // not in legacy
    });
    const plan = data.plan as string;
    const { start, end } = schoolPeriod(school, plan, {
      days: Math.trunc(Number(data.days)),
    });
    const now = new Date();
    const amount = Math.trunc(Number(data.amount_paise));
    // not in legacy (2026-12-06): the amount entered includes GST at the school rate.
    const bps = await this.billing.gstBps('school');
    const tax = phpRound((amount * bps) / (10000 + bps));

    const [grant] = await this.db
      .insert(paymentsTable)
      .values({
        school_id: school.id,
        gateway: 'manual',
        plan,
        amount_paise: BigInt(amount),
        tax_rate_bps: bps,
        tax_paise: BigInt(tax),
        currency: 'INR',
        status: 'paid',
        paid_at: now, // not in legacy (2026-12-06)
        period_start: start,
        period_end: end,
        meta: phpJsonEncode({
          note: data.note ?? null,
          granted_by: Number(user.id),
        }),
        created_at: now,
        updated_at: now,
      })
      .returning();
    // not in legacy (2026-12-05): a grant with an amount received gets a (manual) invoice.
    await this.invoices.issueForSchoolPaymentSafe(grant, true);
    // not in legacy (2026-12-06): money actions are audited.
    await this.audit.log(
      user,
      client,
      'billing.manual_grant',
      { type: 'App\\Models\\Payment', id: grant.id },
      {
        school_id: Number(school.id),
        plan,
        amount_paise: amount,
        period: { start: dateString(start), end: dateString(end) },
        note: data.note ?? null,
      },
    );

    const changed = dirtyFields(school, {
      plan,
      plan_expires_at: end,
      status: 'active',
      payment_due: false, // not in legacy (2026-12-19)
      ...(await limitsForChange(this.db, school, plan)), // not in legacy (2026-12-19)
      // The form always sends the current number: only a changed one overrides the plan's.
      ...(data.max_branches != null &&
        Math.trunc(Number(data.max_branches)) !== school.max_branches && {
          max_branches: Math.trunc(Number(data.max_branches)),
        }),
    });
    if (Object.keys(changed).length) {
      await this.db
        .update(schoolsTable)
        .set({ ...changed, updated_at: now })
        .where(eq(schoolsTable.id, school.id));
    }
    // not in legacy (2026-12-06): a grant of 0 has no invoice, so the admins are told by email (background).
    if (amount === 0)
      void this.invoices
        .recipients({
          billing_email: null,
          billing_name: null,
          user_id: null,
          school_id: school.id,
        })
        .then((to) => this.notices.planActivated({ plan, start, end }, to))
        .catch(() => undefined);
    return ok(
      null,
      `Granted ${school.name} → ${plan} for ${String(data.days as string | number)} days.`,
    );
  }
}
