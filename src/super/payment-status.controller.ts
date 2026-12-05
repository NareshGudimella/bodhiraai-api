import { Controller, Get, Inject, Query, Res } from '@nestjs/common';
import {
  and,
  count,
  desc,
  eq,
  gte,
  inArray,
  lt,
  max,
  sql,
  type SQL,
} from 'drizzle-orm';
import type { Response } from 'express';
import { sendCsv } from '../cms/csv';
import { Roles } from '../common/decorators/auth.decorators';
import { ok } from '../common/http/api-response';
import { ValidationFailed } from '../common/http/api.exception';
import { iso8601 } from '../common/http/laravel';
import { laravelValidate } from '../common/http/laravel-validator';
import { pageFrom, pageMeta } from '../common/http/paginate';
import { RoleGroups } from '../common/roles';
import { deliveryState } from '../billing/invoice.service';
import { DB, type Db } from '../db/db';
import { asc, containsCi } from '../db/helpers';
import {
  invoices,
  payment_events,
  payments as paymentsTable,
  schools,
  users,
} from '../db/schema';
import { IntegrationSettingsService } from '../integrations/integration-settings.service';
import { isConfigured } from '../integrations/integrations';

const DAY = 86_400_000;
const IST = 19_800_000; // UTC+05:30, no DST
const STALE_MS = 30 * 60_000;
const CSV_MAX = 20_000; // shortcut: one query, no streaming; raise or stream if exports outgrow it

const istDay = (t: number) => new Date(t + IST).toISOString().slice(0, 10);
const dayMs = (d: string) => Date.parse(`${d}T00:00:00Z`);

/** Asia/Kolkata calendar day of a stored (UTC) timestamp. */
const istDate = sql<string>`to_char((${paymentsTable.created_at} at time zone 'UTC' at time zone 'Asia/Kolkata')::date, 'YYYY-MM-DD')`;
const countIf = (cond: SQL) =>
  sql<number>`count(*) filter (where ${cond})`.mapWith(Number);
const sumIf = (cond: SQL) =>
  sql<number>`coalesce(sum(${paymentsTable.amount_paise}) filter (where ${cond}), 0)`.mapWith(
    Number,
  );
const isStatus = (s: string) => eq(paymentsTable.status, s);

/**
 * not in legacy (2026-12-05): the payment gateway status dashboard (Super Admin
 * and Accounts): payments, their statuses and the gateway's webhook health.
 */
@Controller('super/payments')
@Roles(...RoleGroups.billing)
export class PaymentStatusController {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly integrations: IntegrationSettingsService,
  ) {}

  /** `from`/`to` (Y-m-d, IST days, inclusive) → UTC bounds of created_at. */
  private range(query: Record<string, unknown>, defaulted: boolean) {
    const errors: Record<string, string[]> = {};
    const day = (k: 'from' | 'to') => {
      const v = query[k];
      if (v === undefined || v === null || v === '') return null;
      if (
        typeof v !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}$/.test(v) ||
        Number.isNaN(dayMs(v)) ||
        new Date(dayMs(v)).toISOString().slice(0, 10) !== v
      )
        errors[k] = [`The ${k} field must match the format Y-m-d.`];
      return typeof v === 'string' ? v : null;
    };
    let from = day('from');
    let to = day('to');
    if (Object.keys(errors).length) throw new ValidationFailed(errors);
    if (defaulted) {
      to ??= istDay(Date.now());
      from ??= istDay(dayMs(to) - 29 * DAY);
    }
    if (from && to && from > to)
      throw ValidationFailed.field(
        'to',
        'The to field must be a date after or equal to from.',
      );
    if (from && to && (dayMs(to) - dayMs(from)) / DAY + 1 > 366)
      throw ValidationFailed.field(
        'to',
        'The range may not be longer than 366 days.',
      );
    return {
      from,
      to,
      where: and(
        from
          ? gte(paymentsTable.created_at, new Date(dayMs(from) - IST))
          : undefined,
        to
          ? lt(paymentsTable.created_at, new Date(dayMs(to) + DAY - IST))
          : undefined,
      ),
    };
  }

  private async filters(query: Record<string, unknown>) {
    const d = await laravelValidate(this.db, query, {
      status: ['nullable', 'in:pending,paid,failed,refunded'],
      kind: ['nullable', 'in:school,individual'],
      gateway: ['nullable', 'string', 'max:30'],
      q: ['nullable', 'string', 'max:100'],
      per_page: ['nullable', 'integer', 'min:1', 'max:100'],
    });
    const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
    return {
      status: str(d.status),
      kind: str(d.kind),
      gateway: str(d.gateway),
      q: str(d.q),
      per_page: d.per_page ? Number(d.per_page) : undefined,
    };
  }

  private txWhere(
    f: { status?: string; kind?: string; gateway?: string; q?: string },
    range: SQL | undefined,
  ) {
    return and(
      range,
      f.status ? eq(paymentsTable.status, f.status) : undefined,
      f.kind ? eq(paymentsTable.kind, f.kind) : undefined,
      f.gateway ? eq(paymentsTable.gateway, f.gateway) : undefined,
      f.q
        ? sql`(${containsCi(paymentsTable.gateway_order_id, f.q)} or ${containsCi(paymentsTable.gateway_payment_id, f.q)} or ${containsCi(schools.name, f.q)} or ${containsCi(users.name, f.q)} or ${containsCi(users.email, f.q)})`
        : undefined,
    );
  }

  private txSelect() {
    return this.db
      .select({
        p: paymentsTable,
        school: { id: schools.id, name: schools.name },
        user: { id: users.id, name: users.name, email: users.email },
      })
      .from(paymentsTable)
      .leftJoin(schools, eq(paymentsTable.school_id, schools.id))
      .leftJoin(users, eq(paymentsTable.user_id, users.id));
  }

  private row(
    r: Awaited<ReturnType<PaymentStatusController['txSelect']>>[number],
  ) {
    const { p } = r;
    return {
      id: Number(p.id),
      kind: p.kind,
      school: r.school
        ? { id: Number(r.school.id), name: r.school.name }
        : null,
      user: r.user
        ? { id: Number(r.user.id), name: r.user.name, email: r.user.email }
        : null,
      plan: p.plan,
      amount_paise: Number(p.amount_paise),
      currency: p.currency,
      status: p.status,
      gateway: p.gateway,
      order_id: p.gateway_order_id,
      payment_id: p.gateway_payment_id,
      method: p.method,
      failure_reason: p.failure_reason,
      created_at: iso8601(p.created_at),
      paid_at: iso8601(p.paid_at),
      updated_at: iso8601(p.updated_at),
    };
  }

  @Get('dashboard')
  async dashboard(@Query() query: Record<string, unknown>) {
    const f = await this.filters(query);
    const { from, to, where: inRange } = this.range(query, true);
    const scope = and(
      f.kind ? eq(paymentsTable.kind, f.kind) : undefined,
      f.gateway ? eq(paymentsTable.gateway, f.gateway) : undefined,
    );
    const where = and(inRange, scope);
    const sums = {
      paid: countIf(isStatus('paid')),
      failed: countIf(isStatus('failed')),
      pending: countIf(isStatus('pending')),
      paid_amount_paise: sumIf(isStatus('paid')),
    };
    const group = (key: SQL) =>
      this.db
        .select({ key, ...sums })
        .from(paymentsTable)
        .where(where)
        .groupBy(key)
        .orderBy(key);
    const staleAt = new Date(Date.now() - STALE_MS);
    const stuck = and(
      scope,
      isStatus('pending'),
      lt(paymentsTable.created_at, staleAt),
    );
    const [[t], days, byGateway, byKind, stale, failures] = await Promise.all([
      this.db
        .select({
          count: count(),
          ...sums,
          failed_amount_paise: sumIf(isStatus('failed')),
          pending_amount_paise: sumIf(isStatus('pending')),
        })
        .from(paymentsTable)
        .where(where),
      group(istDate),
      group(sql`${paymentsTable.gateway}::text`),
      group(sql`${paymentsTable.kind}`),
      this.txSelect()
        .where(stuck)
        .orderBy(asc(paymentsTable.created_at), asc(paymentsTable.id))
        .limit(20),
      this.txSelect()
        .where(and(where, isStatus('failed')))
        .orderBy(desc(paymentsTable.updated_at), asc(paymentsTable.id))
        .limit(10),
    ]);
    const perDay = new Map(days.map((d) => [d.key, d]));
    const by_day = [];
    for (let d = from!; d <= to!; d = istDay(dayMs(d) + DAY)) {
      const r = perDay.get(d);
      by_day.push({
        date: d,
        paid: r?.paid ?? 0,
        failed: r?.failed ?? 0,
        pending: r?.pending ?? 0,
        paid_amount_paise: r?.paid_amount_paise ?? 0,
      });
    }
    const split = (rows: typeof byGateway, name: 'gateway' | 'kind') =>
      rows.map((r) => ({
        [name]: r.key,
        paid: r.paid,
        failed: r.failed,
        pending: r.pending,
        paid_amount_paise: r.paid_amount_paise,
      }));
    const short = (r: (typeof stale)[number]) => {
      const x = this.row(r);
      return {
        id: x.id,
        kind: x.kind,
        who: r.school?.name ?? r.user?.name ?? null,
        plan: x.plan,
        amount_paise: x.amount_paise,
        gateway: x.gateway,
        order_id: x.order_id,
        created_at: x.created_at,
      };
    };
    const decided = t.paid + t.failed;
    return ok({
      range: { from, to },
      totals: {
        count: t.count,
        paid: t.paid,
        failed: t.failed,
        pending: t.pending,
        success_rate: decided ? t.paid / decided : null,
        paid_amount_paise: t.paid_amount_paise,
        failed_amount_paise: t.failed_amount_paise,
        pending_amount_paise: t.pending_amount_paise,
      },
      by_day,
      by_gateway: split(byGateway, 'gateway'),
      by_kind: split(byKind, 'kind'),
      stale_pending: stale.map(short),
      recent_failures: failures.map((r) => ({
        ...short(r),
        failure_reason: r.p.failure_reason,
        updated_at: iso8601(r.p.updated_at),
      })),
      gateway: await this.health(),
    });
  }

  /** The gateway card: configuration, webhook deliveries and the latest paid payment. */
  private async health() {
    const cfg = await this.integrations.get('payments');
    const active = cfg.gateway;
    const key = active === 'stripe' ? cfg.stripe_secret : cfg.razorpay_key_id;
    const mode = /^(rzp_live_|sk_live)/.test(key ?? '')
      ? 'live'
      : /^(rzp_test_|sk_test)/.test(key ?? '')
        ? 'test'
        : null;
    const webhookSecretSet =
      active === 'none'
        ? false
        : !!(active === 'stripe'
            ? cfg.stripe_webhook_secret
            : cfg.razorpay_webhook_secret);
    const since = new Date(Date.now() - DAY);
    const [last, [counts], [paid], [stuck]] = await Promise.all([
      this.db.query.payment_events.findFirst({
        orderBy: [desc(payment_events.id)],
      }),
      this.db
        .select({
          total: count(),
          rejected:
            sql<number>`count(*) filter (where ${payment_events.outcome} = 'rejected')`.mapWith(
              Number,
            ),
        })
        .from(payment_events)
        .where(gte(payment_events.created_at, since)),
      this.db
        .select({ at: max(paymentsTable.paid_at) })
        .from(paymentsTable)
        .where(isStatus('paid')),
      // Abandoned checkouts are normal, so only the last day's pending orders count as stuck.
      this.db
        .select({ n: count() })
        .from(paymentsTable)
        .where(
          and(
            isStatus('pending'),
            lt(paymentsTable.created_at, new Date(Date.now() - STALE_MS)),
            gte(paymentsTable.created_at, since),
          ),
        ),
    ]);
    const problems: string[] = [];
    let status: 'ok' | 'warning' | 'down' = 'ok';
    if (!isConfigured('payments', cfg)) {
      status = 'down';
      problems.push(
        active === 'none'
          ? 'No payment gateway is selected'
          : 'The gateway keys are missing',
      );
    } else {
      if (!webhookSecretSet) problems.push('No webhook secret is set');
      if (counts.rejected)
        problems.push(
          `${counts.rejected} webhook(s) rejected in the last 24 hours`,
        );
      if (stuck.n)
        problems.push(`${stuck.n} payment(s) pending for over 30 minutes`);
      if (problems.length) status = 'warning';
    }
    return {
      active,
      mode,
      webhook_secret_set: webhookSecretSet,
      last_webhook_at: iso8601(last?.created_at),
      last_webhook_ok: last
        ? last.signature_ok &&
          (last.outcome === 'applied' || last.outcome === 'ignored')
        : null,
      webhooks_24h: counts.total,
      rejected_24h: counts.rejected,
      last_paid_at: iso8601(paid.at),
      status,
      reason: problems.length ? problems.join('; ') : 'Working normally',
    };
  }

  @Get('transactions')
  async transactions(@Query() query: Record<string, unknown>) {
    const f = await this.filters(query);
    const where = this.txWhere(f, this.range(query, false).where);
    const page = pageFrom(query.page);
    const perPage = f.per_page ?? 25;
    const [rows, [{ total }]] = await Promise.all([
      this.txSelect()
        .where(where)
        .orderBy(desc(paymentsTable.created_at), desc(paymentsTable.id))
        .offset((page - 1) * perPage)
        .limit(perPage),
      this.db
        .select({ total: count() })
        .from(paymentsTable)
        .leftJoin(schools, eq(paymentsTable.school_id, schools.id))
        .leftJoin(users, eq(paymentsTable.user_id, users.id))
        .where(where),
    ]);
    // not in legacy (2026-12-05): each paid payment's invoice and its delivery state.
    const inv = rows.length
      ? await this.db.query.invoices.findMany({
          where: inArray(
            invoices.payment_id,
            rows.map((r) => r.p.id),
          ),
        })
      : [];
    return ok(
      rows.map((r) => {
        const i = inv.find((x) => x.payment_id === r.p.id);
        return {
          ...this.row(r),
          invoice: i
            ? { id: Number(i.id), number: i.number, ...deliveryState(i, true) }
            : null,
        };
      }),
      null,
      pageMeta(page, perPage, total),
    );
  }

  @Get('transactions.csv')
  async csv(@Query() query: Record<string, unknown>, @Res() res: Response) {
    const f = await this.filters(query);
    const rows = await this.txSelect()
      .where(this.txWhere(f, this.range(query, false).where))
      .orderBy(desc(paymentsTable.created_at), desc(paymentsTable.id))
      .limit(CSV_MAX);
    sendCsv(
      res,
      'payment-transactions.csv',
      [
        'ID',
        'Created',
        'Paid',
        'Status',
        'Kind',
        'Name',
        'Email',
        'Plan',
        'Amount',
        'Currency',
        'Gateway',
        'Order',
        'Payment',
        'Method',
        'Failure reason',
      ],
      rows.map((r) => {
        const x = this.row(r);
        return [
          x.id,
          r.p.created_at,
          r.p.paid_at,
          x.status,
          x.kind,
          r.school?.name ?? r.user?.name,
          r.user?.email,
          x.plan,
          (x.amount_paise / 100).toFixed(2),
          x.currency,
          x.gateway,
          x.order_id,
          x.payment_id,
          x.method,
          x.failure_reason,
        ];
      }),
    );
  }

  @Get('events')
  async events(@Query() query: Record<string, unknown>) {
    const page = pageFrom(query.page);
    const perPage = 20;
    const [rows, total] = await Promise.all([
      this.db.query.payment_events.findMany({
        orderBy: [desc(payment_events.id)],
        offset: (page - 1) * perPage,
        limit: perPage,
      }),
      this.db.$count(payment_events),
    ]);
    return ok(
      rows.map((e) => ({
        id: Number(e.id),
        gateway: e.gateway,
        event: e.event,
        order_id: e.order_id,
        payment_id: e.payment_id,
        signature_ok: e.signature_ok,
        outcome: e.outcome,
        error: e.error,
        created_at: iso8601(e.created_at),
      })),
      null,
      pageMeta(page, perPage, total),
    );
  }
}
