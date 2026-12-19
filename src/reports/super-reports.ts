import { sql, type SQL } from 'drizzle-orm';
import { Role } from '../common/roles';
import { USER_MORPH } from '../billing/billing.constants';
import type { users } from '../db/types';
import { inWindow, pct, query, type ReportDef, type Row } from './report-kit';

/** not in legacy (2026-12-05): the Super Admin's reports (super_admin; accounts the money ones, sales its own institutions'). */
const PLAN: ReportDef['filters'][number] = {
  name: 'plan',
  label: 'Plan',
  type: 'text',
};
const INSTITUTION: ReportDef['filters'][number] = {
  name: 'institution',
  label: 'Institution',
  type: 'institution',
};
const sum = (rows: Row[], k: string) =>
  rows.reduce((n, r) => n + Number(r[k] ?? 0), 0);

/** Sales sees the institutions it created only (`schools.created_by`), like /super/schools. */
const own = (a: users, alias = 's'): SQL =>
  a.role === (Role.Sales as string)
    ? sql`and ${sql.raw(alias)}.created_by = ${a.id}`
    : sql``;
const eqIf = (col: string, v: string | undefined): SQL =>
  v ? sql`and ${sql.raw(col)} = ${v}` : sql``;
const idIf = (col: string, v: string | undefined): SQL =>
  v ? sql`and ${sql.raw(col)} = ${v}::bigint` : sql``;
const LIVE = sql`s.deleted_at is null`;

const institutions: ReportDef = {
  key: 'institutions',
  title: 'Institutions',
  description:
    'Every institution with its status, plan, seats used against the limit, people and expiry.',
  roles: [Role.SuperAdmin, Role.Sales],
  dates: { what: 'Created' },
  filters: [
    {
      name: 'status',
      label: 'Status',
      type: 'select',
      options: [
        ['active', 'Active'],
        ['inactive', 'Inactive'],
        ['suspended', 'Suspended'],
      ],
    },
    PLAN,
  ],
  async run(c) {
    const sales = c.actor.role === (Role.Sales as string);
    // Sales never sees plan, expiry or seat limits (PLATFORM_ONLY_FIELDS).
    const rows = await query(
      c.db,
      sql`select s.name, s.code, s.status, s.plan,
        to_char(s.plan_expires_at + interval '5 hours 30 minutes', 'YYYY-MM-DD') as plan_expires_at,
        (select count(*) from users u where u.school_id = s.id and u.role = 'student') as students,
        s.max_students,
        (select count(*) from users u where u.school_id = s.id and u.role = 'teacher') as teachers,
        s.max_teachers,
        (select count(*) from branches b where b.school_id = s.id) as branches,
        to_char(s.created_at + interval '5 hours 30 minutes', 'YYYY-MM-DD') as created_at
      from schools s
      where ${LIVE} and not s.is_direct ${own(c.actor)}
        ${eqIf('s.status', c.f.status)} ${sales ? sql`` : eqIf('s.plan', c.f.plan)}
        ${c.f.from || c.f.to ? sql`and ${inWindow('s.created_at', c)}` : sql``}
      order by s.name, s.id`,
    );
    for (const r of rows) {
      r.seats_pct = pct(Number(r.students), Number(r.max_students));
      if (sales) {
        r.plan = null;
        r.plan_expires_at = null;
        r.max_students = null;
        r.max_teachers = null;
        r.seats_pct = null;
      }
    }
    const soon = new Date(Date.now() + 30 * 86_400_000)
      .toISOString()
      .slice(0, 10);
    const today = new Date().toISOString().slice(0, 10);
    return {
      summary: [
        { label: 'Institutions', value: rows.length, fmt: 'int' },
        {
          label: 'Active',
          value: rows.filter((r) => r.status === 'active').length,
          fmt: 'int',
        },
        { label: 'Students', value: sum(rows, 'students'), fmt: 'int' },
        { label: 'Teachers', value: sum(rows, 'teachers'), fmt: 'int' },
        ...(sales
          ? []
          : [
              {
                label: 'Expiring in 30 days',
                value: rows.filter(
                  (r) =>
                    r.plan_expires_at &&
                    r.plan_expires_at >= today &&
                    r.plan_expires_at <= soon,
                ).length,
                fmt: 'int' as const,
              },
            ]),
      ],
      columns: [
        { key: 'name', label: 'Institution' },
        { key: 'code', label: 'Code' },
        { key: 'status', label: 'Status' },
        ...(sales
          ? []
          : [
              { key: 'plan', label: 'Plan' },
              {
                key: 'plan_expires_at',
                label: 'Plan expires',
                fmt: 'date' as const,
              },
              {
                key: 'max_students',
                label: 'Student limit',
                fmt: 'int' as const,
              },
              { key: 'seats_pct', label: 'Seats used', fmt: 'pct' as const },
              {
                key: 'max_teachers',
                label: 'Teacher limit',
                fmt: 'int' as const,
              },
            ]),
        { key: 'students', label: 'Students', fmt: 'int' },
        { key: 'teachers', label: 'Teachers', fmt: 'int' },
        { key: 'branches', label: 'Branches', fmt: 'int' },
        { key: 'created_at', label: 'Created', fmt: 'date' },
      ],
      rows,
      chart: { title: 'Students per institution', x: 'name', y: 'students' },
    };
  },
};

const growth: ReportDef = {
  key: 'growth',
  title: 'Growth',
  description:
    'New institutions, students, teachers and parents per day, week or month.',
  roles: [Role.SuperAdmin, Role.Sales],
  dates: { days: 90 },
  filters: [
    {
      name: 'group',
      label: 'Group by',
      type: 'select',
      options: [
        ['day', 'Day'],
        ['week', 'Week'],
        ['month', 'Month'],
      ],
    },
    INSTITUTION,
  ],
  async run(c) {
    const g = c.f.group ?? 'month';
    const step = g === 'day' ? '1 day' : g === 'week' ? '1 week' : '1 month';
    const fmt = g === 'month' ? 'YYYY-MM' : 'YYYY-MM-DD';
    const rows = await query(
      c.db,
      sql`with p as (
          select generate_series(date_trunc(${g}, ${c.from}::timestamp), ${c.to}::timestamp, ${step}::interval) as d
        ), u as (
          select date_trunc(${g}, u.created_at + interval '5 hours 30 minutes') as d, u.role, count(*) as n
          from users u left join schools s on s.id = u.school_id
          where u.role in ('student', 'teacher', 'parent') and ${inWindow('u.created_at', c)}
            ${own(c.actor)} ${idIf('u.school_id', c.f.institution)}
          group by 1, 2
        ), i as (
          select date_trunc(${g}, s.created_at + interval '5 hours 30 minutes') as d, count(*) as n
          from schools s
          where ${LIVE} and not s.is_direct and ${inWindow('s.created_at', c)}
            ${own(c.actor)} ${idIf('s.id', c.f.institution)}
          group by 1
        )
        select to_char(p.d, ${fmt}) as period,
          coalesce((select n from i where i.d = p.d), 0) as institutions,
          coalesce((select n from u where u.d = p.d and u.role = 'student'), 0) as students,
          coalesce((select n from u where u.d = p.d and u.role = 'teacher'), 0) as teachers,
          coalesce((select n from u where u.d = p.d and u.role = 'parent'), 0) as parents
        from p order by p.d`,
    );
    return {
      summary: [
        {
          label: 'New institutions',
          value: sum(rows, 'institutions'),
          fmt: 'int',
        },
        { label: 'New students', value: sum(rows, 'students'), fmt: 'int' },
        { label: 'New teachers', value: sum(rows, 'teachers'), fmt: 'int' },
        { label: 'New parents', value: sum(rows, 'parents'), fmt: 'int' },
      ],
      columns: [
        {
          key: 'period',
          label: g === 'week' ? 'Week starting' : g === 'day' ? 'Day' : 'Month',
        },
        { key: 'institutions', label: 'New institutions', fmt: 'int' },
        { key: 'students', label: 'New students', fmt: 'int' },
        { key: 'teachers', label: 'New teachers', fmt: 'int' },
        { key: 'parents', label: 'New parents', fmt: 'int' },
      ],
      rows,
      chart: { title: 'New students', x: 'period', y: 'students' },
    };
  },
};

const DIMS: Record<string, [string, string]> = {
  month: [
    "to_char(p.created_at + interval '5 hours 30 minutes', 'YYYY-MM')",
    'Month',
  ],
  plan: ['p.plan', 'Plan'],
  gateway: ['p.gateway', 'Gateway'],
  kind: [
    "case when p.kind = 'school' then 'School' else 'Individual' end",
    'Paid by',
  ],
  institution: ["coalesce(s.name, 'Individual students')", 'Institution'],
};
const revenue: ReportDef = {
  key: 'revenue',
  title: 'Revenue & payments',
  description:
    'The payments ledger by month, plan, gateway, school or individual: collected, failed, refunded and pending.',
  roles: [Role.SuperAdmin, Role.Accounts],
  dates: { days: 365 },
  filters: [
    {
      name: 'by',
      label: 'Group by',
      type: 'select',
      options: [
        ['month', 'Month'],
        ['plan', 'Plan'],
        ['gateway', 'Gateway'],
        ['kind', 'School or individual'],
        ['institution', 'Institution'],
      ],
    },
    {
      name: 'kind',
      label: 'Paid by',
      type: 'select',
      options: [
        ['school', 'School'],
        ['individual', 'Individual'],
      ],
    },
    PLAN,
    { name: 'gateway', label: 'Gateway', type: 'text' },
    INSTITUTION,
    { name: 'currency', label: 'Currency', type: 'text' },
  ],
  async run(c) {
    const by = c.f.by ?? 'month';
    const [dim, label] = DIMS[by];
    const rows = await query(
      c.db,
      sql`select ${sql.raw(dim)} as grp,
          count(*) as payments,
          count(*) filter (where p.status = 'paid') as paid_count,
          coalesce(sum(p.amount_paise) filter (where p.status = 'paid'), 0) as collected,
          count(*) filter (where p.status = 'failed') as failed_count,
          coalesce(sum(p.amount_paise) filter (where p.status = 'failed'), 0) as failed,
          count(*) filter (where p.status = 'refunded') as refunded_count,
          coalesce(sum(p.amount_paise) filter (where p.status = 'refunded'), 0) as refunded,
          coalesce(sum(p.amount_paise) filter (where p.status = 'pending'), 0) as pending
        from payments p left join schools s on s.id = p.school_id
        where ${inWindow('p.created_at', c)} and p.currency = ${c.f.currency ?? 'INR'}
          ${eqIf('p.kind', c.f.kind)} ${eqIf('p.plan', c.f.plan)} ${eqIf('p.gateway', c.f.gateway)}
          ${idIf('p.school_id', c.f.institution)}
        group by 1
        order by ${by === 'month' ? sql`1` : sql`collected desc, 1`}`,
    );
    const total = sum(rows, 'payments');
    return {
      summary: [
        { label: 'Collected', value: sum(rows, 'collected'), fmt: 'paise' },
        { label: 'Failed', value: sum(rows, 'failed'), fmt: 'paise' },
        { label: 'Refunded', value: sum(rows, 'refunded'), fmt: 'paise' },
        { label: 'Pending', value: sum(rows, 'pending'), fmt: 'paise' },
        { label: 'Payments', value: total, fmt: 'int' },
        {
          label: 'Success rate',
          value: pct(
            sum(rows, 'paid_count'),
            sum(rows, 'paid_count') + sum(rows, 'failed_count'),
          ),
          fmt: 'pct',
        },
      ],
      columns: [
        { key: 'grp', label },
        { key: 'payments', label: 'Payments', fmt: 'int' },
        { key: 'collected', label: 'Collected', fmt: 'paise' },
        { key: 'failed_count', label: 'Failed', fmt: 'int' },
        { key: 'failed', label: 'Failed amount', fmt: 'paise' },
        { key: 'refunded_count', label: 'Refunds', fmt: 'int' },
        { key: 'refunded', label: 'Refunded', fmt: 'paise' },
        { key: 'pending', label: 'Pending', fmt: 'paise' },
      ],
      rows,
      chart: { title: 'Collected', x: 'grp', y: 'collected', fmt: 'paise' },
    };
  },
};

const subscriptions: ReportDef = {
  key: 'subscriptions',
  title: 'Subscriptions',
  description:
    'Institution plans and individual subscriptions: active, trial, expiring soon and lapsed.',
  roles: [Role.SuperAdmin, Role.Accounts],
  filters: [
    {
      name: 'kind',
      label: 'Type',
      type: 'select',
      options: [
        ['institution', 'Institution'],
        ['individual', 'Individual'],
      ],
    },
    {
      name: 'state',
      label: 'State',
      type: 'select',
      options: [
        ['active', 'Active'],
        ['trial', 'Trial'],
        ['expiring', 'Expiring'],
        ['lapsed', 'Lapsed'],
      ],
    },
    {
      name: 'days',
      label: 'Expiring within (days)',
      type: 'number',
      min: 1,
      max: 365,
    },
    PLAN,
    INSTITUTION,
  ],
  async run(c) {
    const days = Number(c.f.days ?? 30);
    const kind = c.f.kind;
    const rows = await query(
      c.db,
      sql`select * from (
          select 'Institution' as kind, s.name, s.plan, s.status, s.plan_expires_at as ends, s.id as school_id,
            case when s.plan_expires_at is null then 'active'
              when s.plan_expires_at < current_date then 'lapsed'
              when s.plan_expires_at <= current_date + ${days}::int then 'expiring'
              else 'active' end as state
          from schools s where ${LIVE} and not s.is_direct
          union all
          select 'Individual', u.name, sub.plan, sub.status,
            case when sub.status = 'trialing' then sub.trial_ends_at::date else sub.current_period_end end,
            null::bigint,
            case when sub.status not in ('active', 'trialing') then 'lapsed'
              when coalesce(case when sub.status = 'trialing' then sub.trial_ends_at::date else sub.current_period_end end, current_date) < current_date then 'lapsed'
              when sub.status = 'trialing' then 'trial'
              when sub.current_period_end <= current_date + ${days}::int then 'expiring'
              else 'active' end
          from subscriptions sub join users u on u.id = sub.subscribable_id
          where sub.subscribable_type = ${USER_MORPH}
      ) x
      where true ${kind ? sql`and x.kind = ${kind === 'institution' ? 'Institution' : 'Individual'}` : sql``}
        ${eqIf('x.state', c.f.state)} ${eqIf('x.plan', c.f.plan)} ${idIf('x.school_id', c.f.institution)}
      order by x.ends asc nulls last, x.name, x.kind`,
    );
    for (const r of rows) {
      r.ends = r.ends ? new Date(r.ends).toISOString().slice(0, 10) : null;
      delete r.school_id;
    }
    const n = (s: string) => rows.filter((r) => r.state === s).length;
    return {
      summary: [
        { label: 'Active', value: n('active'), fmt: 'int' },
        { label: 'Trial', value: n('trial'), fmt: 'int' },
        { label: `Expiring in ${days} days`, value: n('expiring'), fmt: 'int' },
        { label: 'Lapsed', value: n('lapsed'), fmt: 'int' },
      ],
      columns: [
        { key: 'kind', label: 'Type' },
        { key: 'name', label: 'Name' },
        { key: 'plan', label: 'Plan' },
        { key: 'status', label: 'Status' },
        { key: 'state', label: 'State' },
        { key: 'ends', label: 'Ends', fmt: 'date' },
      ],
      rows,
    };
  },
};

const scoreAvg = sql`round(avg(case when qa.total_marks > 0 then qa.score::float8 / qa.total_marks * 100 end)::numeric, 1)`;
const engagement: ReportDef = {
  key: 'engagement',
  title: 'Engagement',
  description:
    'Per institution: people who signed in, lessons completed, tests attempted and the average score.',
  roles: [Role.SuperAdmin],
  dates: { days: 30 },
  filters: [INSTITUTION, PLAN],
  async run(c) {
    const rows = await query(
      c.db,
      sql`select s.name, s.plan,
        (select count(*) from users u where u.school_id = s.id and u.role in ('student', 'teacher')) as users,
        (select count(*) from users u where u.school_id = s.id and u.role in ('student', 'teacher') and ${inWindow('u.last_login_at', c)}) as active_users,
        (select count(*) from lesson_progress lp join users u on u.id = lp.student_id
          where u.school_id = s.id and lp.status = 'completed' and ${inWindow('lp.completed_at', c)}) as lessons,
        (select count(*) from quiz_attempts qa join users u on u.id = qa.student_id
          where u.school_id = s.id and qa.status = 'submitted' and ${inWindow('qa.submitted_at', c)}) as tests,
        (select ${scoreAvg} from quiz_attempts qa join users u on u.id = qa.student_id
          where u.school_id = s.id and qa.status = 'submitted' and ${inWindow('qa.submitted_at', c)}) as avg_score
      from schools s where ${LIVE} ${idIf('s.id', c.f.institution)} ${eqIf('s.plan', c.f.plan)}
      order by s.name, s.id`,
    );
    return {
      summary: [
        {
          label: 'Active people',
          value: sum(rows, 'active_users'),
          fmt: 'int',
        },
        { label: 'Lessons completed', value: sum(rows, 'lessons'), fmt: 'int' },
        { label: 'Tests attempted', value: sum(rows, 'tests'), fmt: 'int' },
      ],
      columns: [
        { key: 'name', label: 'Institution' },
        { key: 'plan', label: 'Plan' },
        { key: 'users', label: 'Students and teachers', fmt: 'int' },
        { key: 'active_users', label: 'Signed in', fmt: 'int' },
        { key: 'lessons', label: 'Lessons completed', fmt: 'int' },
        { key: 'tests', label: 'Tests attempted', fmt: 'int' },
        { key: 'avg_score', label: 'Average score', fmt: 'pct' },
      ],
      rows,
      chart: { title: 'Lessons completed', x: 'name', y: 'lessons' },
    };
  },
};

const aiUsage: ReportDef = {
  key: 'ai-usage',
  title: 'AI usage',
  description: 'AI tutor sessions, messages and tokens per institution.',
  roles: [Role.SuperAdmin],
  dates: { days: 30 },
  filters: [INSTITUTION, PLAN],
  async run(c) {
    const rows = await query(
      c.db,
      sql`select s.name, s.plan, s.ai_daily_token_limit as daily_limit,
        (select count(*) from ai_chat_sessions cs join users u on u.id = cs.user_id
          where u.school_id = s.id and ${inWindow('cs.created_at', c)}) as sessions,
        (select count(distinct cs.user_id) from ai_chat_sessions cs join users u on u.id = cs.user_id
          where u.school_id = s.id and ${inWindow('cs.created_at', c)}) as users,
        (select count(*) from ai_chat_messages m join ai_chat_sessions cs on cs.id = m.session_id join users u on u.id = cs.user_id
          where u.school_id = s.id and ${inWindow('m.created_at', c)}) as messages,
        (select coalesce(sum(m.tokens), 0) from ai_chat_messages m join ai_chat_sessions cs on cs.id = m.session_id join users u on u.id = cs.user_id
          where u.school_id = s.id and ${inWindow('m.created_at', c)}) as tokens
      from schools s where ${LIVE} ${idIf('s.id', c.f.institution)} ${eqIf('s.plan', c.f.plan)}
      order by tokens desc, s.name, s.id`,
    );
    return {
      summary: [
        { label: 'Sessions', value: sum(rows, 'sessions'), fmt: 'int' },
        { label: 'Messages', value: sum(rows, 'messages'), fmt: 'int' },
        { label: 'Tokens', value: sum(rows, 'tokens'), fmt: 'int' },
      ],
      columns: [
        { key: 'name', label: 'Institution' },
        { key: 'plan', label: 'Plan' },
        { key: 'users', label: 'People', fmt: 'int' },
        { key: 'sessions', label: 'Sessions', fmt: 'int' },
        { key: 'messages', label: 'Messages', fmt: 'int' },
        { key: 'tokens', label: 'Tokens', fmt: 'int' },
        { key: 'daily_limit', label: 'Daily token limit', fmt: 'int' },
      ],
      rows,
      chart: { title: 'Tokens', x: 'name', y: 'tokens' },
    };
  },
};

export const SUPER_REPORTS: ReportDef[] = [
  institutions,
  growth,
  revenue,
  subscriptions,
  engagement,
  aiUsage,
];
