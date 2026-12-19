import { Controller, Get, Inject, Query, Res } from '@nestjs/common';
import {
  and,
  count,
  desc,
  eq,
  gte,
  inArray,
  lt,
  sql,
  type AnyColumn,
  type SQL,
} from 'drizzle-orm';
import type { Response } from 'express';
import { sendCsv } from '../cms/csv';
import { Roles } from '../common/decorators/auth.decorators';
import { ok, paginated } from '../common/http/api-response';
import { ValidationFailed } from '../common/http/api.exception';
import { iso8601, jsonCast } from '../common/http/laravel';
import { laravelValidate } from '../common/http/laravel-validator';
import { pageFrom } from '../common/http/paginate';
import { Role } from '../common/roles';
import { DB, type Db } from '../db/db';
import { asc, containsCi } from '../db/helpers';
import {
  audit_logs,
  login_events as ev,
  personal_access_tokens,
  schools,
  users,
} from '../db/schema';

// not in legacy (2026-12-05): the Super Admin's Login activity dashboard and Audit log (security data).

const DAY = 86_400_000;
const IST = 19_800_000; // UTC+05:30, no DST
const CSV_MAX = 20_000; // shortcut: one query, no streaming; raise or stream if exports outgrow it
const FAILS = ['failed', 'rate_limited', 'otp_invalid'];
const MIN_SUSPICIOUS = 5;

const istDay = (t: number) => new Date(t + IST).toISOString().slice(0, 10);
const dayMs = (d: string) => Date.parse(`${d}T00:00:00Z`);
const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
const id = (v: unknown) =>
  typeof v === 'string' || typeof v === 'number' ? BigInt(v) : undefined;
const countIf = (cond: SQL) =>
  sql<number>`count(*) filter (where ${cond})`.mapWith(Number);
const istDate = (col: SQL | typeof ev.created_at) =>
  sql<string>`to_char((${col} at time zone 'UTC' at time zone 'Asia/Kolkata')::date, 'YYYY-MM-DD')`;

/** `from`/`to` (Y-m-d, IST days, inclusive) → UTC bounds of `col`. */
function range(
  query: Record<string, unknown>,
  col: AnyColumn,
  defaultDays?: number,
) {
  const errors: Record<string, string[]> = {};
  const day = (k: 'from' | 'to') => {
    const v = query[k];
    if (v === undefined || v === null || v === '') return null;
    if (
      typeof v !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(v) ||
      Number.isNaN(dayMs(v)) ||
      istDay(dayMs(v) - IST) !== v
    )
      errors[k] = [`The ${k} field must match the format Y-m-d.`];
    return typeof v === 'string' ? v : null;
  };
  let from = day('from');
  let to = day('to');
  if (Object.keys(errors).length) throw new ValidationFailed(errors);
  if (defaultDays) {
    to ??= istDay(Date.now());
    from ??= istDay(dayMs(to) - (defaultDays - 1) * DAY);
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
      from ? gte(col, new Date(dayMs(from) - IST)) : undefined,
      to ? lt(col, new Date(dayMs(to) + DAY - IST)) : undefined,
    ),
  };
}

const person = (
  u: {
    id: bigint | null;
    name: string | null;
    email: string | null;
    role?: string | null;
  } | null,
) =>
  u?.id
    ? { id: Number(u.id), name: u.name, email: u.email, role: u.role ?? null }
    : null;
const school = (s: { id: bigint | null; name: string | null } | null) =>
  s?.id ? { id: Number(s.id), name: s.name } : null;

@Controller('super/login-activity')
@Roles(Role.SuperAdmin)
export class LoginActivityController {
  constructor(@Inject(DB) private readonly db: Db) {}

  private async filters(query: Record<string, unknown>) {
    const d = await laravelValidate(this.db, query, {
      event: [
        'nullable',
        'in:login,logout,logout_others,logout_all,session_revoked,password_reset',
      ],
      result: [
        'nullable',
        'in:success,failed,rate_limited,inactive,invited,otp_invalid,otp_expired',
      ],
      method: ['nullable', 'in:password,otp,invite,handoff,school_page'],
      app: ['nullable', 'in:web,mobile'],
      role: ['nullable', 'string', 'max:30'],
      school: ['nullable', 'integer', 'min:1'],
      user: ['nullable', 'integer', 'min:1'],
      q: ['nullable', 'string', 'max:100'],
      per_page: ['nullable', 'integer', 'min:1', 'max:100'],
    });
    return {
      event: str(d.event),
      result: str(d.result),
      method: str(d.method),
      app: str(d.app),
      role: str(d.role),
      school: id(d.school),
      user: id(d.user),
      q: str(d.q),
      per_page: d.per_page ? Number(d.per_page) : 25,
    };
  }

  private scope(f: Awaited<ReturnType<LoginActivityController['filters']>>) {
    return and(
      f.event ? eq(ev.event, f.event) : undefined,
      f.result ? eq(ev.result, f.result) : undefined,
      f.method ? eq(ev.method, f.method) : undefined,
      f.app ? eq(ev.app, f.app) : undefined,
      f.role ? eq(ev.role, f.role) : undefined,
      f.school ? eq(ev.school_id, f.school) : undefined,
      f.user ? eq(ev.user_id, f.user) : undefined,
      f.q
        ? sql`(${containsCi(users.name, f.q)} or ${containsCi(users.email, f.q)} or ${containsCi(ev.ip, f.q)} or ${containsCi(ev.identifier, f.q)})`
        : undefined,
    );
  }

  private select() {
    return this.db
      .select({
        e: ev,
        user: {
          id: users.id,
          name: users.name,
          email: users.email,
          role: users.role,
        },
        school: { id: schools.id, name: schools.name },
      })
      .from(ev)
      .leftJoin(users, eq(ev.user_id, users.id))
      .leftJoin(schools, eq(ev.school_id, schools.id));
  }

  private row(
    r: Awaited<ReturnType<LoginActivityController['select']>>[number],
  ) {
    const { e } = r;
    return {
      id: Number(e.id),
      event: e.event,
      method: e.method,
      app: e.app,
      result: e.result,
      reason: e.reason,
      role: e.role,
      identifier: e.identifier,
      ip: e.ip,
      user_agent: e.user_agent,
      device: e.device,
      session_id: e.session_id === null ? null : Number(e.session_id),
      created_at: iso8601(e.created_at),
      user: person(r.user),
      school: school(r.school),
    };
  }

  @Get('dashboard')
  async dashboard(@Query() query: Record<string, unknown>) {
    const d = await laravelValidate(this.db, query, {
      role: ['nullable', 'string', 'max:30'],
      school: ['nullable', 'integer', 'min:1'],
      app: ['nullable', 'in:web,mobile'],
    });
    const { from, to, where: inRange } = range(query, ev.created_at, 7);
    const where = and(
      eq(ev.event, 'login'),
      inRange,
      d.role ? eq(ev.role, str(d.role)!) : undefined,
      d.school ? eq(ev.school_id, id(d.school)!) : undefined,
      d.app ? eq(ev.app, str(d.app)!) : undefined,
    );
    const sums = {
      success: countIf(eq(ev.result, 'success')),
      failed: countIf(
        inArray(ev.result, ['failed', 'otp_invalid', 'otp_expired']),
      ),
      rate_limited: countIf(eq(ev.result, 'rate_limited')),
    };
    const group = (key: SQL) =>
      this.db
        .select({ key, ...sums })
        .from(ev)
        .where(where)
        .groupBy(key);
    const who = sql`coalesce(${ev.user_id}::text, ${ev.identifier})`;
    const failing = and(where, inArray(ev.result, FAILS));
    const live = sql`${personal_access_tokens.kind} = 'refresh'
      and ${personal_access_tokens.expires_at} > now()
      and coalesce(${personal_access_tokens.last_used_at}, ${personal_access_tokens.created_at})
        > now() - (case when ${personal_access_tokens.name} in ('web', 'web-handoff') then interval '30 days' else interval '90 days' end)`;

    const [
      [t],
      days,
      byMethod,
      byApp,
      byRole,
      accounts,
      ips,
      recent,
      [sessions],
    ] = await Promise.all([
      this.db
        .select({
          attempts: count(),
          ...sums,
          blocked: countIf(inArray(ev.result, ['inactive', 'invited'])),
          unique_users:
            sql<number>`count(distinct ${ev.user_id}) filter (where ${ev.result} = 'success')`.mapWith(
              Number,
            ),
        })
        .from(ev)
        .where(where),
      group(istDate(ev.created_at)),
      group(sql`${ev.method}`),
      group(sql`${ev.app}`),
      group(sql`${ev.role}`),
      this.db
        .select({
          user: {
            id: users.id,
            name: users.name,
            email: users.email,
            role: users.role,
          },
          identifier: ev.identifier,
          failures: count(),
          last_at: sql<Date>`max(${ev.created_at})`.mapWith(ev.created_at),
          ips: sql<string[]>`array_remove(array_agg(distinct ${ev.ip}), null)`,
        })
        .from(ev)
        .leftJoin(users, eq(ev.user_id, users.id))
        .where(and(failing, sql`${who} is not null`))
        .groupBy(ev.user_id, ev.identifier, users.id)
        .having(sql`count(*) >= ${MIN_SUSPICIOUS}`)
        .orderBy(desc(count()), asc(ev.user_id))
        .limit(20),
      this.db
        .select({
          ip: ev.ip,
          failures: count(),
          accounts: sql<number>`count(distinct ${who})`.mapWith(Number),
          last_at: sql<Date>`max(${ev.created_at})`.mapWith(ev.created_at),
        })
        .from(ev)
        .where(and(failing, sql`${ev.ip} is not null`))
        .groupBy(ev.ip)
        .having(sql`count(*) >= ${MIN_SUSPICIOUS}`)
        .orderBy(desc(count()), asc(ev.ip))
        .limit(20),
      this.select()
        .where(and(where, eq(ev.result, 'success')))
        .orderBy(desc(ev.created_at), desc(ev.id))
        .limit(20),
      this.db
        .select({ n: count() })
        .from(personal_access_tokens)
        .innerJoin(users, eq(users.id, personal_access_tokens.tokenable_id))
        .where(
          and(
            live,
            d.role ? eq(users.role, str(d.role)!) : undefined,
            d.school ? eq(users.school_id, id(d.school)!) : undefined,
          ),
        ),
    ]);

    const perDay = new Map(days.map((r) => [r.key, r]));
    const by_day = [];
    for (let day = from!; day <= to!; day = istDay(dayMs(day) + DAY)) {
      const r = perDay.get(day);
      by_day.push({
        date: day,
        success: r?.success ?? 0,
        failed: r?.failed ?? 0,
        rate_limited: r?.rate_limited ?? 0,
      });
    }
    const split = (rows: typeof byMethod, name: string) =>
      rows
        .sort(
          (a, b) =>
            b.success +
            b.failed +
            b.rate_limited -
            (a.success + a.failed + a.rate_limited),
        )
        .map((r) => ({
          [name]: r.key,
          success: r.success,
          failed: r.failed,
          rate_limited: r.rate_limited,
        }));
    return ok({
      range: { from, to },
      totals: {
        attempts: t.attempts,
        success: t.success,
        failed: t.failed,
        rate_limited: t.rate_limited,
        blocked: t.blocked,
        unique_users: t.unique_users,
        success_rate: t.attempts ? t.success / t.attempts : null,
        active_sessions: sessions.n,
      },
      by_day,
      by_method: split(byMethod, 'method'),
      by_app: split(byApp, 'app'),
      by_role: split(byRole, 'role'),
      suspicious: {
        accounts: accounts.map((a) => ({
          user: person(a.user),
          identifier: a.identifier,
          failures: a.failures,
          last_at: iso8601(a.last_at),
          ips: a.ips,
        })),
        ips: ips.map((i) => ({
          ip: i.ip,
          failures: i.failures,
          accounts: i.accounts,
          last_at: iso8601(i.last_at),
        })),
      },
      recent: recent.map((r) => {
        const x = this.row(r);
        return {
          user: x.user,
          school: x.school,
          method: x.method,
          app: x.app,
          device: x.device,
          ip: x.ip,
          created_at: x.created_at,
        };
      }),
    });
  }

  private async list(query: Record<string, unknown>) {
    const f = await this.filters(query);
    const { where: inRange } = range(query, ev.created_at);
    return { f, where: and(this.scope(f), inRange) };
  }

  @Get('events')
  async events(@Query() query: Record<string, unknown>) {
    const { f, where } = await this.list(query);
    const page = pageFrom(query.page);
    const joined = this.db
      .select({ n: count() })
      .from(ev)
      .leftJoin(users, eq(ev.user_id, users.id))
      .where(where);
    const [[{ n }], rows] = await Promise.all([
      joined,
      this.select()
        .where(where)
        .orderBy(desc(ev.created_at), desc(ev.id))
        .offset((page - 1) * f.per_page)
        .limit(f.per_page),
    ]);
    return paginated({
      items: rows.map((r) => this.row(r)),
      page,
      perPage: f.per_page,
      total: n,
    });
  }

  @Get('events.csv')
  async eventsCsv(
    @Query() query: Record<string, unknown>,
    @Res() res: Response,
  ) {
    const { where } = await this.list(query);
    const rows = (
      await this.select()
        .where(where)
        .orderBy(desc(ev.created_at), desc(ev.id))
        .limit(CSV_MAX)
    ).map((r) => this.row(r));
    sendCsv(
      res,
      'login-events.csv',
      [
        'Time (UTC)',
        'Event',
        'Result',
        'Method',
        'App',
        'User',
        'Email',
        'Typed (masked)',
        'Role',
        'School',
        'IP',
        'Device',
        'Reason',
      ],
      rows.map((r) => [
        new Date(r.created_at!),
        r.event,
        r.result,
        r.method,
        r.app,
        r.user?.name,
        r.user?.email,
        r.identifier,
        r.role,
        r.school?.name,
        r.ip,
        r.device,
        r.reason,
      ]),
    );
  }
}

/** Keys whose values are never shown, whatever an audit row holds. */
const SECRET_KEY =
  /password|passwd|token|authorization|api_?key|_secret$|_key$|^otp$/i;
const redact = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(redact)
    : v && typeof v === 'object'
      ? Object.fromEntries(
          Object.entries(v).map(([k, x]) => [
            k,
            SECRET_KEY.test(k) ? '[hidden]' : redact(x),
          ]),
        )
      : v;

@Controller('super/audit-logs')
@Roles(Role.SuperAdmin)
export class AuditLogsController {
  constructor(@Inject(DB) private readonly db: Db) {}

  private async list(query: Record<string, unknown>) {
    const d = await laravelValidate(this.db, query, {
      action: ['nullable', 'string', 'max:120'],
      user: ['nullable', 'integer', 'min:1'],
      school: ['nullable', 'integer', 'min:1'],
      q: ['nullable', 'string', 'max:100'],
      per_page: ['nullable', 'integer', 'min:1', 'max:100'],
    });
    const q = str(d.q);
    const where = and(
      range(query, audit_logs.created_at).where,
      str(d.action) ? eq(audit_logs.action, str(d.action)!) : undefined,
      d.user ? eq(audit_logs.user_id, id(d.user)!) : undefined,
      d.school ? eq(audit_logs.school_id, id(d.school)!) : undefined,
      q
        ? sql`(${containsCi(audit_logs.action, q)} or ${containsCi(users.name, q)} or ${containsCi(users.email, q)} or ${containsCi(audit_logs.ip_address, q)} or ${containsCi(audit_logs.subject_type, q)})`
        : undefined,
    );
    return { where, per_page: d.per_page ? Number(d.per_page) : 25 };
  }

  private select() {
    return this.db
      .select({
        a: audit_logs,
        user: {
          id: users.id,
          name: users.name,
          email: users.email,
          role: users.role,
        },
        school: { id: schools.id, name: schools.name },
      })
      .from(audit_logs)
      .leftJoin(users, eq(audit_logs.user_id, users.id))
      .leftJoin(schools, eq(audit_logs.school_id, schools.id));
  }

  private row(r: Awaited<ReturnType<AuditLogsController['select']>>[number]) {
    const { a } = r;
    return {
      id: Number(a.id),
      user: person(r.user),
      school: school(r.school),
      action: a.action,
      subject_type: a.subject_type,
      subject_id: a.subject_id === null ? null : Number(a.subject_id),
      changes: redact(jsonCast(a.changes)),
      ip_address: a.ip_address,
      user_agent: a.user_agent,
      created_at: iso8601(a.created_at),
    };
  }

  @Get('actions')
  async actions() {
    const rows = await this.db
      .selectDistinct({ action: audit_logs.action })
      .from(audit_logs)
      .orderBy(asc(audit_logs.action));
    return ok(rows.map((r) => r.action));
  }

  @Get()
  async index(@Query() query: Record<string, unknown>) {
    const { where, per_page } = await this.list(query);
    const page = pageFrom(query.page);
    const [[{ n }], rows] = await Promise.all([
      this.db
        .select({ n: count() })
        .from(audit_logs)
        .leftJoin(users, eq(audit_logs.user_id, users.id))
        .where(where),
      this.select()
        .where(where)
        .orderBy(desc(audit_logs.created_at), desc(audit_logs.id))
        .offset((page - 1) * per_page)
        .limit(per_page),
    ]);
    return paginated({
      items: rows.map((r) => this.row(r)),
      page,
      perPage: per_page,
      total: n,
    });
  }

  @Get('export.csv')
  async csv(@Query() query: Record<string, unknown>, @Res() res: Response) {
    const { where } = await this.list(query);
    const rows = (
      await this.select()
        .where(where)
        .orderBy(desc(audit_logs.created_at), desc(audit_logs.id))
        .limit(CSV_MAX)
    ).map((r) => this.row(r));
    sendCsv(
      res,
      'audit-log.csv',
      [
        'Time (UTC)',
        'Action',
        'User',
        'Email',
        'School',
        'Subject',
        'Subject id',
        'IP',
        'Changes',
      ],
      rows.map((r) => [
        new Date(r.created_at!),
        r.action,
        r.user?.name,
        r.user?.email,
        r.school?.name,
        r.subject_type,
        r.subject_id,
        r.ip_address,
        r.changes === null ? null : JSON.stringify(r.changes),
      ]),
    );
  }
}
