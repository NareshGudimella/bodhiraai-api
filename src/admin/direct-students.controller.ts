import {
  Body,
  Controller,
  Get,
  Inject,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { and, count, desc, eq, gte, inArray, lt, or, sql } from 'drizzle-orm';
import { CurrentUser, Roles } from '../common/decorators/auth.decorators';
import { individualSchool } from '../common/direct-school';
import { ok } from '../common/http/api-response';
import { iso8601, modelNotFound } from '../common/http/laravel';
import { laravelValidate } from '../common/http/laravel-validator';
import { pageFrom, pageMeta } from '../common/http/paginate';
import { ID_MAX, NEW_PASSWORD_RULES, PHONE_FORMAT } from '../common/http/rules';
import { RoleGroups } from '../common/roles';
import { DB, type Db } from '../db/db';
import { asc, containsCi, myDesc, mySum } from '../db/helpers';
import {
  invoices,
  schools,
  subscriptions,
  users as usersTable,
} from '../db/schema';
import type { users } from '../db/types';
import { deliveryState } from '../billing/invoice.service';
import { AdminService } from './admin.service';
import { userInsights } from './user-insights';

const USER_TYPE = 'App\\Models\\User';

const subscriptionResource = (s: {
  public_id: string;
  plan: string;
  status: string;
  trial_ends_at: Date | null;
  current_period_end: Date | null;
}) => ({
  public_id: s.public_id,
  plan: s.plan,
  status: s.status,
  trial_ends_at: iso8601(s.trial_ends_at),
  current_period_end: s.current_period_end
    ? s.current_period_end.toISOString().slice(0, 10)
    : null,
});

/**
 * not in legacy (docs/roles-contract.md): individual students (Bodhira Direct) for
 * the Super Admin, Sales and Accounts, and the platform lists of their
 * subscriptions and invoices for Accounts (and the Super Admin).
 * Linking their parents is `/admin/users/:user/links` (school-web.controller.ts).
 */
@Controller('super')
export class DirectStudentsController {
  constructor(
    private readonly admin: AdminService,
    @Inject(DB) private readonly db: Db,
  ) {}

  /** Direct students, newest first, with their latest subscription. */
  @Roles(...RoleGroups.direct)
  @Get('direct-students')
  async list(@Query() query: Record<string, unknown>) {
    const data = await laravelValidate(this.db, query, {
      q: ['nullable', 'string', 'max:120'],
      per_page: ['nullable', 'integer', 'min:1', 'max:100'],
      // not in legacy (2026-11-29): by the latest subscription's status; `none` = never subscribed
      sub: ['nullable', 'string', 'max:30'],
    });
    const perPage = data.per_page ? Number(data.per_page) : 20;
    const page = pageFrom(query.page);
    const q = data.q as string | null | undefined;
    const me = sql`${sql.identifier('users')}.${sql.identifier('id')}`;
    const latestStatus = sql`(select s.status from subscriptions as s where s.subscribable_type = ${USER_TYPE} and s.subscribable_id = ${me} order by s.id desc limit 1)`;
    const sub = data.sub as string | null | undefined;
    const where = and(
      sub === 'none'
        ? sql`${latestStatus} is null`
        : sub
          ? sql`${latestStatus} = ${sub}`
          : undefined,
      eq(usersTable.role, 'student'),
      individualSchool(usersTable.school_id),
      q
        ? or(
            containsCi(usersTable.name, q),
            containsCi(usersTable.email, q),
            containsCi(usersTable.phone, q),
          )
        : undefined,
    );
    const [items, total] = await Promise.all([
      this.db.query.users.findMany({
        where,
        orderBy: [myDesc(usersTable.created_at), asc(usersTable.id)],
        offset: (page - 1) * perPage,
        limit: perPage,
        with: {
          syllabi: { columns: { name: true, board: true, grade: true } },
        },
        // not in legacy (2026-11-29): learning activity per student (one page of rows)
        extras: {
          parents_count:
            sql<number>`(select count(*) from parent_student as ps where ps.student_id = ${me})`
              .mapWith(Number)
              .as('parents_count'),
          lessons_completed:
            sql<number>`(select count(*) from lesson_progress as lp where lp.student_id = ${me} and lp.status = 'completed')`
              .mapWith(Number)
              .as('lessons_completed'),
          quiz_attempts:
            sql<number>`(select count(*) from quiz_attempts as qa where qa.student_id = ${me} and qa.submitted_at is not null)`
              .mapWith(Number)
              .as('quiz_attempts'),
          quiz_avg: sql<
            number | null
          >`(select round(avg(qa.score * 100.0 / nullif(qa.total_marks, 0))) from quiz_attempts as qa where qa.student_id = ${me} and qa.submitted_at is not null)`
            .mapWith((v) => (v === null ? null : Number(v)))
            .as('quiz_avg'),
          ai_messages:
            sql<number>`(select count(*) from ai_chat_messages as m join ai_chat_sessions as cs on cs.id = m.session_id where cs.user_id = ${me} and m.role = 'user')`
              .mapWith(Number)
              .as('ai_messages'),
        },
      }),
      this.db.$count(usersTable, where),
    ]);
    const subs = items.length
      ? await this.db
          .select()
          .from(subscriptions)
          .where(
            and(
              eq(subscriptions.subscribable_type, USER_TYPE),
              inArray(
                subscriptions.subscribable_id,
                items.map((u) => u.id),
              ),
            ),
          )
          .orderBy(asc(subscriptions.id))
      : [];
    const latest = new Map(subs.map((s) => [s.subscribable_id, s])); // the newest wins
    return ok(
      items.map((u) => ({
        id: u.id,
        public_id: u.public_id,
        name: u.name,
        email: u.email,
        phone: u.phone,
        username: u.username,
        grade: u.grade,
        status: u.status,
        created_at: iso8601(u.created_at),
        // not in legacy (2026-11-29)
        last_login_at: iso8601(u.last_login_at),
        syllabus: u.syllabi
          ? {
              name: u.syllabi.name,
              board: u.syllabi.board,
              grade: u.syllabi.grade,
            }
          : null,
        parents_count: u.parents_count,
        lessons_completed: u.lessons_completed,
        quiz_attempts: u.quiz_attempts,
        quiz_avg: u.quiz_avg,
        ai_messages: u.ai_messages,
        subscription: latest.get(u.id)
          ? subscriptionResource(latest.get(u.id)!)
          : null,
      })),
      null,
      pageMeta(page, perPage, total),
    );
  }

  /** Add a Bodhira Direct student with the same trial subscription as self sign-up. */
  /**
   * not in legacy (2026-11-29): one individual student (the student page): profile,
   * syllabus, subscription history, learning summary, and invoices for those who see money
   * (super admin, accounts). By numeric id or public id; anyone else 404s.
   */
  @Roles(...RoleGroups.direct)
  @Get('direct-students/:student')
  async show(@CurrentUser() actor: users, @Param('student') raw: string) {
    const u = await this.db.query.users.findFirst({
      where: and(
        /^\d+$/.test(raw)
          ? eq(usersTable.id, BigInt(raw))
          : eq(usersTable.public_id, raw),
        eq(usersTable.role, 'student'),
        individualSchool(usersTable.school_id),
      ),
      with: { syllabi: { columns: { name: true, board: true, grade: true } } },
    });
    if (!u) throw modelNotFound('User', raw);
    const money = (RoleGroups.billing as string[]).includes(actor.role);
    const [subs, invoiceRows, insights] = await Promise.all([
      this.db
        .select()
        .from(subscriptions)
        .where(
          and(
            eq(subscriptions.subscribable_type, USER_TYPE),
            eq(subscriptions.subscribable_id, u.id),
          ),
        )
        .orderBy(desc(subscriptions.id)),
      money
        ? this.db
            .select()
            .from(invoices)
            .where(eq(invoices.user_id, u.id))
            .orderBy(desc(invoices.issued_at), desc(invoices.id))
            .limit(20)
        : Promise.resolve([]),
      userInsights(this.db, u),
    ]);
    return ok({
      id: u.id,
      public_id: u.public_id,
      name: u.name,
      email: u.email,
      phone: u.phone,
      username: u.username,
      grade: u.grade,
      status: u.status,
      gender: u.gender,
      created_at: iso8601(u.created_at),
      last_login_at: iso8601(u.last_login_at),
      syllabus: u.syllabi
        ? {
            name: u.syllabi.name,
            board: u.syllabi.board,
            grade: u.syllabi.grade,
          }
        : null,
      subscription: subs[0] ? subscriptionResource(subs[0]) : null,
      subscriptions: subs.map((x) => ({
        ...subscriptionResource(x),
        created_at: iso8601(x.created_at),
      })),
      ...(money && {
        invoices: invoiceRows.map((i) => ({
          id: i.id,
          public_id: i.public_id,
          number: i.number,
          plan_name: i.plan_name,
          cycle: i.cycle,
          total_paise: i.total_paise,
          currency: i.currency,
          status: i.status,
          issued_at: iso8601(i.issued_at),
          paid_at: iso8601(i.paid_at),
        })),
      }),
      insights: 'student' in insights ? insights.student : null,
    });
  }

  @Roles(...RoleGroups.direct)
  @Post('direct-students')
  async create(@CurrentUser() actor: users, @Body() body: unknown) {
    const data = await laravelValidate(this.db, body, {
      name: ['required', 'string', 'max:120'],
      email: ['nullable', 'email', 'max:160', 'unique:users,email'],
      phone: [
        'nullable',
        'string',
        'max:20',
        PHONE_FORMAT,
        'unique:users,phone',
      ],
      username: [
        'nullable',
        'string',
        'max:40',
        'regex:/^[a-zA-Z0-9._\\-]+$/',
        'unique:users,username',
      ],
      gender: ['nullable', 'string', 'max:10'],
      grade: ['nullable', 'string', 'max:10'],
      dob: ['nullable', 'date', 'before:today', 'after:1900-01-01'],
      password: ['required', 'string', ...NEW_PASSWORD_RULES],
      // not in legacy: the plan the trial starts on (default: the 7-day trial).
      plan_key: ['nullable', 'string', 'max:50', 'exists:plans,key'],
      syllabus_id: [
        'nullable',
        'integer',
        'min:1',
        `max:${ID_MAX}`,
        'exists:syllabi,id',
      ],
    });
    const u = await this.admin.createUser(actor, { ...data, role: 'student' });
    const sub = await this.db.query.subscriptions.findFirst({
      where: and(
        eq(subscriptions.subscribable_type, USER_TYPE),
        eq(subscriptions.subscribable_id, u.id),
      ),
      orderBy: [desc(subscriptions.id)],
    });
    return ok(
      {
        id: u.id,
        public_id: u.public_id,
        username: u.username,
        subscription: sub ? subscriptionResource(sub) : null,
      },
      'Student added.',
    );
  }

  /** Platform list: subscriptions of individual students. */
  @Roles(...RoleGroups.billing)
  @Get('subscriptions')
  async subscriptionList(@Query() query: Record<string, unknown>) {
    const data = await laravelValidate(this.db, query, {
      status: ['nullable', 'string', 'max:30'],
      q: ['nullable', 'string', 'max:120'],
      per_page: ['nullable', 'integer', 'min:1', 'max:100'],
    });
    const perPage = data.per_page ? Number(data.per_page) : 25;
    const page = pageFrom(query.page);
    const q = data.q as string | null | undefined;
    const join = and(
      eq(usersTable.id, subscriptions.subscribable_id),
      eq(subscriptions.subscribable_type, USER_TYPE),
    );
    const search = q
      ? or(containsCi(usersTable.name, q), containsCi(usersTable.email, q))
      : undefined;
    const where = and(
      data.status ? eq(subscriptions.status, data.status as string) : undefined,
      search,
    );
    const rows = await this.db
      .select({ s: subscriptions, u: usersTable })
      .from(subscriptions)
      .innerJoin(usersTable, join)
      .where(where)
      .orderBy(myDesc(subscriptions.created_at), asc(subscriptions.id))
      .limit(perPage)
      .offset((page - 1) * perPage);
    const [{ total }] = await this.db
      .select({ total: count() })
      .from(subscriptions)
      .innerJoin(usersTable, join)
      .where(where);
    // Not in legacy (2026-11-29): `meta.summary` for the same search, every status (the page's figures and tabs).
    const now = new Date();
    const day = 86_400_000;
    const today = new Date(`${now.toISOString().slice(0, 10)}T00:00:00Z`);
    const when = (cond: ReturnType<typeof and>) =>
      sql<number>`count(*) filter (where ${cond})`.mapWith(Number);
    const trialing = eq(subscriptions.status, 'trialing');
    const [byStatus, [soon]] = await Promise.all([
      this.db
        .select({ k: subscriptions.status, n: count() })
        .from(subscriptions)
        .innerJoin(usersTable, join)
        .where(search)
        .groupBy(subscriptions.status),
      this.db
        .select({
          trials_ending_7d: when(
            and(
              trialing,
              gte(subscriptions.trial_ends_at, now),
              lt(subscriptions.trial_ends_at, new Date(+now + 7 * day)),
            ),
          ),
          trials_over: when(
            and(trialing, lt(subscriptions.trial_ends_at, now)),
          ),
          renewing_7d: when(
            and(
              eq(subscriptions.status, 'active'),
              gte(subscriptions.current_period_end, today),
              lt(subscriptions.current_period_end, new Date(+today + 8 * day)),
            ),
          ),
          period_ended: when(
            and(
              inArray(subscriptions.status, ['active', 'past_due']),
              lt(subscriptions.current_period_end, today),
            ),
          ),
        })
        .from(subscriptions)
        .innerJoin(usersTable, join)
        .where(search),
    ]);
    return ok(
      rows.map(({ s, u }) => ({
        ...subscriptionResource(s),
        id: s.id,
        student: {
          id: u.id,
          public_id: u.public_id,
          name: u.name,
          email: u.email,
        },
        created_at: iso8601(s.created_at),
      })),
      null,
      {
        ...pageMeta(page, perPage, total),
        summary: {
          by_status: Object.fromEntries(byStatus.map((r) => [r.k, r.n])),
          ...soon,
        },
      },
    );
  }

  /** Platform list: invoices of individual students (not institutions). */
  @Roles(...RoleGroups.billing)
  @Get('invoices')
  async invoiceList(@Query() query: Record<string, unknown>) {
    const data = await laravelValidate(this.db, query, {
      status: ['nullable', 'string', 'max:30'],
      q: ['nullable', 'string', 'max:120'],
      per_page: ['nullable', 'integer', 'min:1', 'max:100'],
    });
    const perPage = data.per_page ? Number(data.per_page) : 25;
    const page = pageFrom(query.page);
    const q = data.q as string | null | undefined;
    // not in legacy (2026-12-05): institution invoices (no student) are listed too.
    const search = and(
      q
        ? or(
            containsCi(invoices.number, q),
            containsCi(usersTable.name, q),
            containsCi(usersTable.email, q),
          )
        : undefined,
    );
    const where = and(
      search,
      data.status ? eq(invoices.status, data.status as string) : undefined,
    );
    const rows = await this.db
      .select({
        i: invoices,
        u: usersTable,
        school: { id: schools.id, name: schools.name },
      })
      .from(invoices)
      .leftJoin(usersTable, eq(usersTable.id, invoices.user_id))
      .leftJoin(schools, eq(schools.id, invoices.school_id))
      .where(where)
      .orderBy(desc(invoices.issued_at), asc(invoices.id))
      .limit(perPage)
      .offset((page - 1) * perPage);
    const [{ total }] = await this.db
      .select({ total: count() })
      .from(invoices)
      .leftJoin(usersTable, eq(usersTable.id, invoices.user_id))
      .where(where);
    // Not in legacy (2026-11-29): `meta.summary`, count and ₹ per status for the same search.
    const byStatus = await this.db
      .select({
        k: invoices.status,
        count: count(),
        total_paise: mySum(invoices.total_paise),
      })
      .from(invoices)
      .leftJoin(usersTable, eq(usersTable.id, invoices.user_id))
      .where(search)
      .groupBy(invoices.status);
    return ok(
      rows.map(({ i, u, school }) => ({
        id: i.id,
        public_id: i.public_id,
        number: i.number,
        plan_key: i.plan_key,
        plan_name: i.plan_name,
        cycle: i.cycle,
        amount_paise: i.amount_paise,
        tax_paise: i.tax_paise,
        total_paise: i.total_paise,
        currency: i.currency,
        status: i.status,
        issued_at: iso8601(i.issued_at),
        paid_at: iso8601(i.paid_at),
        student: u
          ? {
              id: u.id,
              public_id: u.public_id,
              name: u.name,
              email: u.email,
            }
          : null,
        school: school ? { id: school.id, name: school.name } : null,
        manual: !!i.meta && i.meta.includes('"manual"'),
        delivery: deliveryState(i, true),
      })),
      null,
      {
        ...pageMeta(page, perPage, total),
        summary: {
          by_status: Object.fromEntries(
            byStatus.map((r) => [
              r.k,
              { count: r.count, total_paise: r.total_paise ?? 0 },
            ]),
          ),
        },
      },
    );
  }
}
