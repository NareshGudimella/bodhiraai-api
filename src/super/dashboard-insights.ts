import {
  and,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  ne,
  sql,
} from 'drizzle-orm';
import type { AnyColumn, SQL } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import { directSchoolId } from '../common/direct-school';
import { Role } from '../common/roles';
import type { Db } from '../db/db';
import {
  ai_chat_messages,
  attendance,
  contact_messages,
  demo_requests,
  invoices,
  lesson_progress,
  payments,
  quiz_attempts,
  schools,
  subscriptions,
  users,
} from '../db/schema';
import { asc, mySum } from '../db/helpers';

/**
 * Not in legacy (2026-11-28): the extra fields of GET /super/home that feed the
 * Super Admin dashboard's charts. Additive; every query is one grouped
 * aggregate (or a LIMITed list), no per-day loops.
 */

const DAY = 86_400_000;
const iso = (d: Date) => d.toISOString().slice(0, 10);
const startOfTodayUtc = () => new Date(`${iso(new Date())}T00:00:00Z`);
const dayExpr = (col: AnyColumn) => sql<string>`to_char(${col}, 'YYYY-MM-DD')`;
const monthExpr = (col: AnyColumn) => sql<string>`to_char(${col}, 'YYYY-MM')`;
const USER_MORPH = 'App\\Models\\User';

/** `n` consecutive UTC dates ending today, oldest first. */
export function lastDays(n: number, today = startOfTodayUtc()): string[] {
  return Array.from({ length: n }, (_, i) =>
    iso(new Date(today.getTime() - (n - 1 - i) * DAY)),
  );
}

/** `n` consecutive months (`YYYY-MM`) ending with today's, oldest first. */
export function lastMonths(n: number, today = new Date()): string[] {
  return Array.from({ length: n }, (_, i) => {
    const d = new Date(
      Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - (n - 1 - i), 1),
    );
    return d.toISOString().slice(0, 7);
  });
}

type SeriesDay = {
  date: string;
  users: number;
  students: number;
  teachers: number;
  parents: number;
  attempts: number;
  lessons: number;
  ai_messages: number;
};

/** Zero-fills the 60 days of counts, returns the last 30 and both 30-day totals. */
export function shapeTrends(
  days60: string[],
  byDay: Record<keyof Omit<SeriesDay, 'date'>, Map<string, number>>,
) {
  const keys = Object.keys(byDay) as (keyof typeof byDay)[];
  const all: SeriesDay[] = days60.map((date) => {
    const row = { date } as SeriesDay;
    for (const k of keys) row[k] = byDay[k].get(date) ?? 0;
    return row;
  });
  const sum = (rows: SeriesDay[], k: keyof typeof byDay) =>
    rows.reduce((n, r) => n + r[k], 0);
  const half = days60.length / 2;
  const [prev, cur] = [all.slice(0, half), all.slice(half)];
  const totals = Object.fromEntries(
    keys.map((k) => [k, { current: sum(cur, k), previous: sum(prev, k) }]),
  );
  return { series_30d: cur, totals };
}

export async function dashboardInsights(
  db: Db,
  aiLimitPerUser: () => Promise<number>,
) {
  const today = startOfTodayUtc();
  const days60 = lastDays(60, today);
  const from60 = new Date(today.getTime() - 59 * DAY);
  const from30 = new Date(today.getTime() - 29 * DAY);
  const in30 = new Date(today.getTime() + 30 * DAY);
  const months = lastMonths(6);
  const from6m = new Date(`${months[0]}-01T00:00:00Z`);
  const live = and(
    sql`${schools.deleted_at} is null`,
    eq(schools.is_direct, false),
  )!;

  const daily = async (table: PgTable, col: AnyColumn, where?: SQL) => {
    const rows = await db
      .select({ d: dayExpr(col), n: count() })
      .from(table)
      .where(and(gte(col, from60), where))
      .groupBy(dayExpr(col));
    return new Map(rows.map((r) => [r.d, r.n]));
  };

  const [
    userRows,
    attempts,
    lessons,
    aiMessages,
    roleStatus,
    planRows,
    schoolStatusRows,
    directId,
    payRows,
    invRows,
    subRows,
    quiz,
    att,
    ai,
    expiring,
    schoolCaps,
    seatRows,
    holdCount,
    holdList,
    newSchools,
    newUsers,
    demos,
    contacts,
  ] = await Promise.all([
    db
      .select({ d: dayExpr(users.created_at), role: users.role, n: count() })
      .from(users)
      .where(gte(users.created_at, from60))
      .groupBy(dayExpr(users.created_at), users.role),
    daily(quiz_attempts, quiz_attempts.submitted_at),
    daily(lesson_progress, lesson_progress.last_viewed_at),
    daily(ai_chat_messages, ai_chat_messages.created_at),
    db
      .select({ role: users.role, status: users.status, n: count() })
      .from(users)
      .groupBy(users.role, users.status),
    db
      .select({ plan: schools.plan, n: count() })
      .from(schools)
      .where(live)
      .groupBy(schools.plan),
    db
      .select({ status: schools.status, n: count() })
      .from(schools)
      .where(live)
      .groupBy(schools.status),
    directSchoolId(db),
    db
      .select({
        m: monthExpr(payments.created_at),
        s: mySum(payments.amount_paise),
      })
      .from(payments)
      // not in legacy (2026-12-05): school payments only; students' payments are counted from their invoices.
      .where(
        and(
          eq(payments.status, 'paid'),
          eq(payments.kind, 'school'),
          gte(payments.created_at, from6m),
        ),
      )
      .groupBy(monthExpr(payments.created_at)),
    db
      .select({
        m: monthExpr(invoices.paid_at),
        s: mySum(invoices.total_paise),
        n: count(),
      })
      .from(invoices)
      // not in legacy (2026-12-05): students' invoices only; institutions' are counted from their payments.
      .where(
        and(
          eq(invoices.status, 'paid'),
          isNotNull(invoices.user_id),
          gte(invoices.paid_at, from6m),
        ),
      )
      .groupBy(monthExpr(invoices.paid_at)),
    db
      .select({ status: subscriptions.status, n: count() })
      .from(subscriptions)
      .where(eq(subscriptions.subscribable_type, USER_MORPH))
      .groupBy(subscriptions.status),
    db
      .select({
        avg: sql<
          string | null
        >`avg(${quiz_attempts.score} * 100.0 / nullif(${quiz_attempts.total_marks}, 0))`,
        n: count(),
      })
      .from(quiz_attempts)
      .where(
        and(
          isNotNull(quiz_attempts.submitted_at),
          gte(quiz_attempts.submitted_at, from30),
        ),
      ),
    db
      .select({
        present: sql<string>`count(*) filter (where ${attendance.status} in ('present', 'late'))`,
        total: count(),
      })
      .from(attendance)
      .where(gte(attendance.date, from30)),
    db
      .select({
        tokens: mySum(ai_chat_messages.tokens),
        n: count(),
      })
      .from(ai_chat_messages)
      .where(gte(ai_chat_messages.created_at, today)),
    db
      .select({
        id: schools.id,
        slug: schools.slug,
        name: schools.name,
        plan: schools.plan,
        plan_expires_at: schools.plan_expires_at,
      })
      .from(schools)
      .where(
        and(
          live,
          eq(schools.status, 'active'),
          isNotNull(schools.plan_expires_at),
          sql`${schools.plan_expires_at} <= ${iso(in30)}`,
        ),
      )
      .orderBy(asc(schools.plan_expires_at), asc(schools.id))
      .limit(6),
    db
      .select({
        id: schools.id,
        slug: schools.slug,
        name: schools.name,
        max_teachers: schools.max_teachers,
        max_students: schools.max_students,
      })
      .from(schools)
      .where(and(live, eq(schools.status, 'active'))),
    db
      .select({ school_id: users.school_id, role: users.role, n: count() })
      .from(users)
      .where(
        and(
          inArray(users.role, [Role.Teacher, Role.Student]),
          ne(users.status, 'on_hold'),
          isNotNull(users.school_id),
        ),
      )
      .groupBy(users.school_id, users.role),
    db.$count(users, eq(users.status, 'on_hold')),
    db
      .select({
        id: users.id,
        name: users.name,
        role: users.role,
        created_at: users.created_at,
        school: schools.name,
        school_slug: schools.slug,
        school_id: schools.id,
      })
      .from(users)
      .leftJoin(schools, eq(schools.id, users.school_id))
      .where(eq(users.status, 'on_hold'))
      .orderBy(desc(users.created_at), asc(users.id))
      .limit(5),
    db
      .select({
        id: schools.id,
        slug: schools.slug,
        name: schools.name,
        plan: schools.plan,
        created_at: schools.created_at,
      })
      .from(schools)
      .where(live)
      .orderBy(desc(schools.created_at), asc(schools.id))
      .limit(5),
    db
      .select({
        id: users.id,
        name: users.name,
        role: users.role,
        created_at: users.created_at,
      })
      .from(users)
      .orderBy(desc(users.created_at), asc(users.id))
      .limit(6),
    db.$count(
      demo_requests,
      gte(demo_requests.created_at, new Date(today.getTime() - 6 * DAY)),
    ),
    db.$count(
      contact_messages,
      gte(contact_messages.created_at, new Date(today.getTime() - 6 * DAY)),
    ),
  ]);

  // Daily users, split by role.
  const byRole = (role?: Role) => {
    const m = new Map<string, number>();
    for (const r of userRows)
      if (!role || r.role === (role as string))
        m.set(r.d, (m.get(r.d) ?? 0) + r.n);
    return m;
  };
  const trends = shapeTrends(days60, {
    users: byRole(),
    students: byRole(Role.Student),
    teachers: byRole(Role.Teacher),
    parents: byRole(Role.Parent),
    attempts,
    lessons,
    ai_messages: aiMessages,
  });

  const tally = (rows: { n: number }[], pick: (r: never) => string) => {
    const out: Record<string, number> = {};
    for (const r of rows)
      out[pick(r as never)] = (out[pick(r as never)] ?? 0) + r.n;
    return out;
  };
  const usersByRole = tally(roleStatus, (r: { role: string }) => r.role);
  const usersByStatus = tally(roleStatus, (r: { status: string }) => r.status);

  const directStudents = directId
    ? await db.$count(
        users,
        and(eq(users.role, Role.Student), eq(users.school_id, directId)),
      )
    : 0;
  const students = usersByRole[Role.Student] ?? 0;

  const payBy = new Map(payRows.map((r) => [r.m, r.s ?? 0]));
  const invBy = new Map(invRows.map((r) => [r.m, r]));
  const revenue_6m = months.map((month) => ({
    month,
    collected: Math.round((payBy.get(month) ?? 0) / 100),
    invoiced: Math.round(Number(invBy.get(month)?.s ?? 0) / 100),
    invoices: invBy.get(month)?.n ?? 0,
  }));
  const subBy = tally(subRows, (r: { status: string }) => r.status);

  const used = new Map(seatRows.map((r) => [`${r.school_id}:${r.role}`, r.n]));
  const seat_pressure = schoolCaps
    .flatMap((s) =>
      (
        [
          ['teachers', Role.Teacher, s.max_teachers],
          ['students', Role.Student, s.max_students],
        ] as const
      ).map(([label, role, max]) => {
        const u = used.get(`${s.id}:${role}`) ?? 0;
        return {
          id: s.id,
          slug: s.slug,
          name: s.name,
          seat: label,
          used: u,
          max,
          percent: max > 0 ? Math.round((u / max) * 100) : 100,
        };
      }),
    )
    .filter((r) => r.percent >= 90)
    .sort((a, b) => b.percent - a.percent || Number(a.id - b.id))
    .slice(0, 6);

  const tokensToday = ai[0]?.tokens ?? 0;
  const quizAvg = quiz[0]?.avg;
  const attTotal = att[0]?.total ?? 0;

  return {
    trends,
    breakdowns: {
      users_by_role: usersByRole,
      users_by_status: usersByStatus,
      institutions_by_plan: tally(planRows, (r: { plan: string }) => r.plan),
      institutions_by_status: tally(
        schoolStatusRows,
        (r: { status: string }) => r.status,
      ),
      students: {
        direct: directStudents,
        institution: Math.max(0, students - directStudents),
      },
    },
    revenue: {
      months: revenue_6m,
      individual_subscriptions: {
        trialing: subBy.trialing ?? 0,
        paid: subBy.active ?? 0,
        other: Object.entries(subBy)
          .filter(([k]) => k !== 'trialing' && k !== 'active')
          .reduce((n, [, v]) => n + v, 0),
      },
    },
    engagement: {
      quiz_avg_percent_30d:
        quizAvg == null ? null : Math.round(Number(quizAvg)),
      quiz_attempts_30d: quiz[0]?.n ?? 0,
      attendance_percent_30d:
        attTotal > 0
          ? Math.round((Number(att[0]?.present ?? 0) / attTotal) * 100)
          : null,
      ai_tokens_today: tokensToday,
      ai_messages_today: ai[0]?.n ?? 0,
      ai_daily_limit_per_user: await aiLimitPerUser(),
    },
    attention: {
      expiring_plans: expiring.map((s) => {
        const at = s.plan_expires_at as Date;
        return {
          id: s.id,
          slug: s.slug,
          name: s.name,
          plan: s.plan,
          plan_expires_at: iso(at),
          days_left: Math.round((at.getTime() - today.getTime()) / DAY),
        };
      }),
      seat_pressure,
      pending_approvals: {
        count: holdCount,
        items: holdList.map((u) => ({
          id: u.id,
          name: u.name,
          role: u.role,
          school: u.school,
          school_id: u.school_id,
          school_slug: u.school_slug,
          created_at: u.created_at,
        })),
      },
    },
    recent: {
      institutions: newSchools,
      signups: newUsers, // names and roles only: no emails or phones
      leads_7d: { demo_requests: demos, contacts, total: demos + contacts },
    },
  };
}
