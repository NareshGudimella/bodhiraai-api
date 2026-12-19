import { planLimits } from '../billing/plan-limits';
import { IMAGE_MAX_SIDE } from '../storage/image-fit';
import { Inject, Injectable } from '@nestjs/common';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import {
  and,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import { dirtyFields, toModel } from '../common/http/eloquent';
import {
  iso8601,
  jsonCast,
  modelNotFound,
  parseLaravelDate,
  phpJsonEncode,
  routeId,
} from '../common/http/laravel';
import { Role } from '../common/roles';
import { INDIVIDUAL_PLANS, USER_MORPH } from '../billing/billing.constants';
import { DB, type Db } from '../db/db';
import { assertNotDirect } from '../common/direct-school';
import { asc, containsCi, countOf, myDesc, mySum } from '../db/helpers';
import {
  ai_chat_messages,
  ai_chat_sessions,
  attendance,
  branches as branchesTable,
  cache as cacheTable,
  classes,
  lesson_progress,
  quiz_attempts,
  school_syllabus,
  schools as schoolsTable,
  subjects,
  users as usersTable,
} from '../db/schema';
import type { schools, users } from '../db/types';
import { strRandom, strSlug } from '../storage/laravel-str';
import { StorageService } from '../storage/storage.service';
import type { IncomingFile } from '../storage/upload-rules';
import { themeFromImage } from './color-extractor';
import { dayAgo, monthDay, onDay } from '../admin/admin.service';
import { dashboardInsights } from './dashboard-insights';
import { IntegrationSettingsService } from '../integrations/integration-settings.service';
import { PROVIDER_NAMES } from '../integrations/integrations';
import { JobsService } from '../jobs/jobs.service';
import { MailSettingsService } from '../mail/mail-settings.service';
import { redisThrottlerStorage } from '../common/http/redis-throttler-storage';

/** SuperAdminService::PLAN_PRICING: monthly per-school revenue assumption (₹). */
export const PLAN_PRICING: Record<string, number> = {
  free: 0,
  starter: 9999,
  pro: 24999,
  enterprise: 99999,
};

const int = (v: unknown) => Math.trunc(Number(v ?? 0)) || 0;

/** Soft-deleted schools are invisible to Eloquent queries. */
export const LIVE_SCHOOL = isNull(schoolsTable.deleted_at);

/**
 * not in legacy: schools that count in platform figures (dashboard, revenue).
 * Bodhira Direct is left out: its students were "no school" in these figures.
 */
const BILLED_SCHOOL = and(LIVE_SCHOOL, eq(schoolsTable.is_direct, false))!;

const pct = (n: number, total: number) =>
  total > 0 ? Math.round((n / total) * 100) : 0;

/** DATE value for a validated date string. */
const dateValue = (v: unknown) =>
  typeof v === 'string'
    ? new Date(
        `${parseLaravelDate(v)!.stored.toISOString().slice(0, 10)}T00:00:00Z`,
      )
    : null;

/**
 * `date_col <= / >= <datetime>` as legacy compared them: the DATE is taken as
 * midnight, not the datetime truncated to a date.
 */
const dateCmp = (
  col: typeof schoolsTable.plan_expires_at,
  op: '>=' | '<=',
  d: Date,
) => sql`${col} ${sql.raw(op)} ${d.toISOString()}::timestamp`;

/** not in legacy: Sales sees only the institutions it created (`created_by`); everyone else all. */
export const ownSchools = (actor?: users) =>
  actor?.role === (Role.Sales as string)
    ? eq(schoolsTable.created_by, actor.id)
    : undefined;

/**
 * not in legacy: what Sales may not set or see (plan, expiry, seat caps, AI limit,
 * max_branches). Dropped from its requests (silently ignored) and from its responses.
 */
export const PLATFORM_ONLY_FIELDS = [
  'plan',
  'plan_expires_at',
  'max_teachers',
  'max_students',
  'ai_daily_token_limit',
  'max_branches',
  'payment_due',
];
export function withoutPlatformFields<T>(actor: users, obj: T): T {
  if (actor.role !== (Role.Sales as string) || !obj || typeof obj !== 'object')
    return obj;
  const copy = { ...(obj as Record<string, unknown>) };
  for (const k of PLATFORM_ONLY_FIELDS) delete copy[k];
  return copy as T;
}

/** Port of App\Services\SuperAdminService. */
@Injectable()
export class SuperService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly storage: StorageService,
    private readonly integrations: IntegrationSettingsService,
    private readonly jobs: JobsService,
    private readonly mail: MailSettingsService,
  ) {}

  async dashboard() {
    const users = (role: Role) =>
      this.db.$count(usersTable, eq(usersTable.role, role));
    const active = await this.db.query.schools.findMany({
      where: and(BILLED_SCHOOL, eq(schoolsTable.status, 'active')),
      orderBy: [asc(schoolsTable.id)],
    });
    // not in legacy (2026-12-19): a plan that isn't paid yet earns nothing.
    const mrr = active.reduce(
      (n, s) => n + (s.payment_due ? 0 : (PLAN_PRICING[s.plan] ?? 0)),
      0,
    );
    const since = (days: number) => new Date(Date.now() - days * 86_400_000);

    const insights = await dashboardInsights(
      this.db,
      async () => (await this.integrations.get('ai')).daily_token_limit || 5000,
    );
    // The 7-day series, derived from the 30-day one (same shape as before).
    const growth = insights.trends.series_30d.slice(-7).map((d) => ({
      date: monthDay(new Date(`${d.date}T00:00:00Z`)),
      users: d.users,
      attempts: d.attempts,
    }));

    const top = await this.db.query.schools.findMany({
      where: BILLED_SCHOOL,
      orderBy: (t) => [desc(countOf(usersTable, 'school_id', t.id)), asc(t.id)],
      limit: 5,
      extras: (t) => ({
        users_count: countOf(usersTable, 'school_id', t.id).as('users_count'),
        classes_count: countOf(classes, 'school_id', t.id).as('classes_count'),
      }),
    });

    return {
      platform: {
        schools_total: await this.db.$count(schoolsTable, BILLED_SCHOOL),
        schools_active: active.length,
        users_total: await this.db.$count(usersTable),
        students: await users(Role.Student),
        teachers: await users(Role.Teacher),
        parents: await users(Role.Parent),
        classes: await this.db.$count(classes),
        mrr,
        arr_projection: mrr * 12,
        signups_7d: await this.db.$count(
          usersTable,
          gte(usersTable.created_at, since(7)),
        ),
        signups_30d: await this.db.$count(
          usersTable,
          gte(usersTable.created_at, since(30)),
        ),
        ai_sessions: await this.db.$count(ai_chat_sessions),
        ai_messages: await this.db.$count(ai_chat_messages),
        // not in legacy: total plays, replays included (was one per student and lesson).
        lesson_views: Number(
          (
            await this.db
              .select({
                n: sql<string>`coalesce(sum(${lesson_progress.view_count}), 0)`,
              })
              .from(lesson_progress)
          )[0]?.n ?? 0,
        ),
      },
      growth,
      ...insights, // not in legacy: trends, breakdowns, revenue, engagement, attention, recent
      top_schools: top.map((s) => ({
        id: s.id,
        slug: s.slug, // not in legacy
        name: s.name,
        code: s.code,
        plan: s.plan,
        users_count: s.users_count,
        classes_count: s.classes_count,
        status: s.status,
      })),
    };
  }

  async paginatedSchools(
    q: string | null,
    status: string | null,
    plan: string | null,
    perPage: number,
    page: number,
    actor?: users,
  ) {
    const where = and(
      LIVE_SCHOOL,
      ownSchools(actor),
      q
        ? or(
            containsCi(schoolsTable.name, q),
            containsCi(schoolsTable.code, q),
            containsCi(schoolsTable.email, q),
          )
        : undefined,
      status ? eq(schoolsTable.status, status) : undefined,
      plan ? eq(schoolsTable.plan, plan) : undefined,
    );
    const [items, total] = await Promise.all([
      this.db.query.schools.findMany({
        where,
        orderBy: [asc(schoolsTable.name), asc(schoolsTable.id)],
        offset: (page - 1) * perPage,
        limit: perPage,
        extras: (t) => {
          const role = (r: string) => (c: (col: string) => SQL) =>
            sql`${c('role')} = ${r}`;
          const id = sql`${sql.identifier('schools')}.${sql.identifier('id')}`;
          return {
            users_count: countOf(usersTable, 'school_id', t.id).as(
              'users_count',
            ),
            classes_count: countOf(classes, 'school_id', t.id).as(
              'classes_count',
            ),
            // Not in legacy (2026-11-29): the detailed institutions list.
            students_count: countOf(
              usersTable,
              'school_id',
              t.id,
              role('student'),
            ).as('students_count'),
            teachers_count: countOf(
              usersTable,
              'school_id',
              t.id,
              role('teacher'),
            ).as('teachers_count'),
            parents_count: countOf(
              usersTable,
              'school_id',
              t.id,
              role('parent'),
            ).as('parents_count'),
            admins_count: countOf(
              usersTable,
              'school_id',
              t.id,
              role('admin'),
            ).as('admins_count'),
            branches_count: countOf(branchesTable, 'school_id', t.id).as(
              'branches_count',
            ),
            syllabi_count: countOf(school_syllabus, 'school_id', t.id).as(
              'syllabi_count',
            ),
            last_active_at: sql<
              string | null
            >`(select max(u.last_login_at) from users as u where u.school_id = ${id})`.as(
              'last_active_at',
            ),
            created_by_name: sql<
              string | null
            >`(select u.name from users as u where u.id = ${sql.identifier('schools')}.${sql.identifier('created_by')})`.as(
              'created_by_name',
            ),
          };
        },
      }),
      this.db.$count(schoolsTable, where),
    ]);
    return { items, total };
  }

  /** Route-model binding for School (soft-deleted schools 404). */
  async findSchool(raw: string, actor?: users) {
    const id = routeId(raw, 'School');
    const s = await this.db.query.schools.findFirst({
      // not in legacy: Sales sees only the institutions it created; any other 404s (not 403).
      where: and(eq(schoolsTable.id, id), LIVE_SCHOOL, ownSchools(actor)),
      orderBy: [asc(schoolsTable.id)],
    });
    if (!s) throw modelNotFound('School', id);
    return s;
  }

  async schoolDetail(school: schools) {
    const counts = {
      users: await this.db.$count(
        usersTable,
        eq(usersTable.school_id, school.id),
      ),
      classes: await this.db.$count(classes, eq(classes.school_id, school.id)),
      subjects: await this.db.$count(
        subjects,
        eq(subjects.school_id, school.id),
      ),
    };
    const count = (role: Role) =>
      this.db.$count(
        usersTable,
        and(eq(usersTable.school_id, school.id), eq(usersTable.role, role)),
      );
    // The school's students as a subquery, and the sums done by the database (this
    // loaded every submitted attempt of the school to average them in JS).
    const studentIds = this.db
      .select({ id: usersTable.id })
      .from(usersTable)
      .where(
        and(
          eq(usersTable.school_id, school.id),
          eq(usersTable.role, Role.Student),
        ),
      );
    const [att] = await this.db
      .select({
        total: sql<number>`count(*)::int`,
        present: sql<number>`(count(*) filter (where ${attendance.status} = 'present'))::int`,
      })
      .from(attendance)
      .where(inArray(attendance.student_id, studentIds));
    const { total, present } = att;
    // The same float8 operations summed in attempt-id order as the JS reduce did,
    // so the rounded average is identical.
    const [quiz] = await this.db
      .select({
        sum: sql<number>`sum(case when ${quiz_attempts.total_marks} > 0 then (${quiz_attempts.score}::float8 / ${quiz_attempts.total_marks}) * 100 else 0 end order by ${quiz_attempts.id})`,
        n: sql<number>`count(*)::int`,
      })
      .from(quiz_attempts)
      .where(
        and(
          inArray(quiz_attempts.student_id, studentIds),
          eq(quiz_attempts.status, 'submitted'),
        ),
      );
    const avg = quiz.n ? Math.round(Number(quiz.sum) / quiz.n) : 0;
    const admins = await this.db.query.users.findMany({
      where: and(
        eq(usersTable.school_id, school.id),
        eq(usersTable.role, Role.Admin),
      ),
      orderBy: [asc(usersTable.id)],
    });

    return {
      // loadCount() appends the counts after the columns.
      school: toModel('schools', school, {
        users_count: counts.users,
        classes_count: counts.classes,
        subjects_count: counts.subjects,
      }),
      stats: {
        students: await count(Role.Student),
        teachers: await count(Role.Teacher),
        parents: await count(Role.Parent),
        classes: counts.classes,
        subjects: counts.subjects,
        attendance_percent: pct(present, total),
        avg_quiz_percent: avg,
        mrr: PLAN_PRICING[school.plan] ?? 0,
      },
      admins: admins.map((u) => toModel('users', u)),
    };
  }

  async createSchool(data: Record<string, unknown>, actor?: users) {
    const s = (k: string) => (typeof data[k] === 'string' ? data[k] : null);
    const now = new Date();
    // not in legacy (2026-12-19): limits that were not typed come from the chosen plan.
    const limits = await planLimits(this.db, s('plan') ?? 'free');
    const [row] = await this.db
      .insert(schoolsTable)
      .values({
        name: s('name')!,
        slug: `${strSlug(s('name')!)}-${strRandom(4)}`,
        code: s('code') ?? strRandom(6).toUpperCase(),
        email: s('email'),
        phone: s('phone'),
        city: s('city'),
        state: s('state'),
        country: s('country') ?? 'India',
        plan: s('plan') ?? 'free',
        // not in legacy (2026-12-19): nothing is owed on Free.
        payment_due:
          (PLAN_PRICING[s('plan') ?? 'free'] ?? 0) > 0 &&
          [true, 1, '1', 'true'].includes(data.payment_due as string),
        plan_expires_at: dateValue(data.plan_expires_at),
        // Only the web form sends these (the API validates them away).
        max_teachers: int(data.max_teachers ?? limits.max_teachers ?? 10),
        max_students: int(data.max_students ?? limits.max_students ?? 500),
        max_branches: int(data.max_branches ?? limits.max_branches ?? 1) || 1,
        created_by: actor?.id ?? null, // not in legacy: drives Sales visibility
        ai_daily_token_limit: int(
          data.ai_daily_token_limit ??
            ((await this.integrations.get('ai')).daily_token_limit || 5000),
        ),
        status: 'active',
        created_at: now,
        updated_at: now,
      })
      .returning();
    return row;
  }

  /** `$school->syllabi()->sync($ids)`: detach the others, attach the new ones. */
  async syncSyllabi(school: schools, ids: unknown) {
    const wanted = [
      ...new Set(
        (Array.isArray(ids) ? ids : []).map((i) => BigInt(i as string)),
      ),
    ];
    const current = (
      await this.db
        .select({ syllabus_id: school_syllabus.syllabus_id })
        .from(school_syllabus)
        .where(eq(school_syllabus.school_id, school.id))
        .orderBy(asc(school_syllabus.id))
    ).map((r) => r.syllabus_id);
    const detach = current.filter((c) => !wanted.includes(c));
    if (detach.length) {
      await this.db
        .delete(school_syllabus)
        .where(
          and(
            eq(school_syllabus.school_id, school.id),
            inArray(school_syllabus.syllabus_id, detach),
          ),
        );
    }
    const now = new Date();
    for (const id of wanted.filter((w) => !current.includes(w))) {
      await this.db.insert(school_syllabus).values({
        school_id: school.id,
        syllabus_id: id,
        created_at: now,
        updated_at: now,
      });
    }
  }

  /**
   * SuperAdminService::attachLogo: replace the logo file, then store it and
   * the theme derived from its colours (`settings.theme`).
   */
  async attachLogo(school: schools, logo: IncomingFile) {
    await this.storage.delete(school.logo);
    const url = await this.storage.store(
      logo,
      'image',
      `schools/${school.id}/logo`,
      { private: true, maxSide: IMAGE_MAX_SIDE.logo }, // security: not in legacy: served by signed link
    );
    const theme = await themeFromImage(logo.buffer);
    const settings = jsonCast<Record<string, unknown>>(school.settings) ?? {};
    settings.theme = theme;
    const [row] = await this.db
      .update(schoolsTable)
      .set({
        logo: url,
        settings: phpJsonEncode(settings),
        updated_at: new Date(),
      })
      .where(eq(schoolsTable.id, school.id))
      .returning();
    return row;
  }

  /** `$school->fill(only([...]))->save()`: writes only what changed. */
  async updateSchool(school: schools, data: Record<string, unknown>) {
    // not in legacy: Bodhira Direct gets no school plan and no seat caps (sending
    // its current values, as the edit form does, is fine).
    if (school.is_direct) {
      if (
        (data.plan && data.plan !== school.plan) ||
        ('plan_expires_at' in data && data.plan_expires_at)
      )
        assertNotDirect(school, 'be billed as a school');
      for (const k of ['max_teachers', 'max_students'] as const) {
        if (k in data && data[k] !== null && int(data[k]) !== school[k])
          assertNotDirect(school, 'have seat caps');
      }
      if (
        'max_branches' in data &&
        int(data.max_branches) !== school.max_branches
      )
        assertNotDirect(school, 'have branches');
    }
    const fields: Record<string, unknown> = {};
    for (const k of [
      'name',
      'email',
      'phone',
      'city',
      'state',
      'country',
      'plan',
    ] as const) {
      // Not in legacy: schools.plan is NOT NULL, so an empty plan means
      // "unchanged" (the web form's "Keep current") rather than a null write.
      if (k === 'plan' && !data[k]) continue;
      if (k in data) fields[k] = data[k];
    }
    if ('plan_expires_at' in data)
      fields.plan_expires_at = dateValue(data.plan_expires_at);
    // Only the web form sends these (the API validates them away).
    for (const k of [
      'max_teachers',
      'max_students',
      'ai_daily_token_limit',
      'max_branches',
    ] as const) {
      if (k === 'max_branches' && data[k] === null) continue; // NOT NULL
      if (k in data) fields[k] = data[k] === null ? null : int(data[k]);
    }
    // not in legacy (2026-12-19): moved to Free, so nothing is owed any more.
    if (fields.plan === 'free') fields.payment_due = false;
    const dirty = dirtyFields(school, fields);
    if (!Object.keys(dirty).length) return school;
    const [row] = await this.db
      .update(schoolsTable)
      .set({ ...dirty, updated_at: new Date() })
      .where(eq(schoolsTable.id, school.id))
      .returning();
    return row;
  }

  async toggleSchool(school: schools) {
    const [row] = await this.db
      .update(schoolsTable)
      .set({
        status: school.status === 'active' ? 'inactive' : 'active',
        updated_at: new Date(),
      })
      .where(eq(schoolsTable.id, school.id))
      .returning();
    return row;
  }

  async platformUsers(
    role: string | null,
    schoolId: bigint | null,
    q: string | null,
    perPage: number,
    page: number,
  ) {
    const where = and(
      role ? eq(usersTable.role, role) : undefined,
      schoolId ? eq(usersTable.school_id, schoolId) : undefined,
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
          schools: { columns: { name: true, slug: true, deleted_at: true } },
        },
        // Not in legacy (2026-11-29): per-row detail for the role pages. Small correlated sub-queries on one page
        // of users (25 by default); each is 0/null where it doesn't apply to the role.
        extras: () => {
          const me = sql`${sql.identifier('users')}.${sql.identifier('id')}`;
          return {
            branch_name: sql<
              string | null
            >`(select b.name from branches as b where b.id = ${sql.identifier('users')}.${sql.identifier('branch_id')})`.as(
              'branch_name',
            ),
            class_names: sql<
              string | null
            >`(select string_agg(c.grade || '-' || c.section, ', ' order by c.grade, c.section) from class_student as cs join classes as c on c.id = cs.class_id where cs.student_id = ${me})`.as(
              'class_names',
            ),
            parents_count:
              sql<number>`(select count(*) from parent_student as ps where ps.student_id = ${me})`
                .mapWith(Number)
                .as('parents_count'),
            children_count:
              sql<number>`(select count(*) from parent_student as ps where ps.parent_id = ${me})`
                .mapWith(Number)
                .as('children_count'),
            classes_led:
              sql<number>`(select count(*) from classes as c where c.class_teacher_id = ${me})`
                .mapWith(Number)
                .as('classes_led'),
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
            subscription: sql<
              string | null
            >`(select s.plan || ':' || s.status from subscriptions as s where s.subscribable_type = ${USER_MORPH} and s.subscribable_id = ${me} order by s.id desc limit 1)`.as(
              'subscription',
            ),
            // Teaching detail: only computed when listing teachers (NULL otherwise).
            teaching: (role === 'teacher'
              ? sql<string | null>`(select json_build_object(
                  'subjects', (select string_agg(distinct sb.name, ', ') from class_subject as x join subjects as sb on sb.id = x.subject_id where x.teacher_id = ${me}),
                  'classes', (select count(*) from (select x.class_id from class_subject as x where x.teacher_id = ${me} union select c.id from classes as c where c.class_teacher_id = ${me}) as t),
                  'students', (select count(distinct cs.student_id) from class_student as cs where cs.class_id in (select x.class_id from class_subject as x where x.teacher_id = ${me} union select c.id from classes as c where c.class_teacher_id = ${me})),
                  'assignments', (select count(*) from assignments as a where a.teacher_id = ${me}),
                  'to_grade', (select count(*) from assignment_submissions as su join assignments as a on a.id = su.assignment_id where a.teacher_id = ${me} and su.submitted_at is not null and su.graded_at is null),
                  'quizzes', (select count(*) from quizzes as q where q.created_by = ${me}),
                  'quizzes_published', (select count(*) from quizzes as q where q.created_by = ${me} and q.is_published),
                  'live_upcoming', (select count(*) from live_classes as l where l.host_id = ${me} and l.scheduled_at > now() and l.status <> 'cancelled'),
                  'live_held', (select count(*) from live_classes as l where l.host_id = ${me} and l.scheduled_at <= now() and l.status <> 'cancelled')
                )::text)`
              : sql<string | null>`null`
            ).as('teaching'),
            // Family detail: only computed when listing parents (NULL otherwise).
            family: (role === 'parent'
              ? sql<string | null>`(select json_build_object(
                  'children', coalesce((select json_agg(json_build_object(
                      'name', k.name,
                      'relation', ps.relation,
                      'grade', k.grade,
                      'school', ks.name,
                      'classes', (select string_agg(c.grade || '-' || c.section, ', ') from class_student as cs join classes as c on c.id = cs.class_id where cs.student_id = k.id),
                      'last_login_at', k.last_login_at,
                      'lessons', (select count(*) from lesson_progress as lp where lp.student_id = k.id and lp.status = 'completed'),
                      'quiz_avg', (select round(avg(qa.score * 100.0 / nullif(qa.total_marks, 0))) from quiz_attempts as qa where qa.student_id = k.id and qa.submitted_at is not null)
                    ) order by k.name)
                    from parent_student as ps join users as k on k.id = ps.student_id left join schools as ks on ks.id = k.school_id
                    where ps.parent_id = ${me}), '[]'::json),
                  'conversations', (select count(*) from conversations as cv where cv.user_one_id = ${me} or cv.user_two_id = ${me}),
                  'messages_sent', (select count(*) from messages as m where m.sender_id = ${me}),
                  'last_message_at', (select max(m.created_at) from messages as m where m.sender_id = ${me})
                )::text)`
              : sql<string | null>`null`
            ).as('family'),
            // not in legacy: platform access detail, only when listing super admins (NULL otherwise).
            access: (role === 'super_admin'
              ? sql<string | null>`(select json_build_object(
                  'sessions', (select count(*) from personal_access_tokens as t where t.tokenable_type = ${USER_MORPH} and t.tokenable_id = ${me} and (t.expires_at is null or t.expires_at > now())),
                  'actions_30d', (select count(*) from audit_logs as al where al.user_id = ${me} and al.created_at > now() - interval '30 days'),
                  'impersonations_30d', (select count(*) from audit_logs as al where al.user_id = ${me} and al.action = 'user.impersonate' and al.created_at > now() - interval '30 days'),
                  'last_action', (select al.action from audit_logs as al where al.user_id = ${me} order by al.id desc limit 1),
                  'last_action_at', (select max(al.created_at) from audit_logs as al where al.user_id = ${me})
                )::text)`
              : sql<string | null>`null`
            ).as('access'),
          };
        },
      }),
      this.db.$count(usersTable, where),
    ]);
    return { items, total };
  }

  async revenue() {
    const all = await this.db.query.schools.findMany({
      where: BILLED_SCHOOL,
      orderBy: [asc(schoolsTable.id)],
    });
    const groups = new Map<string, schools[]>();
    for (const s of all.filter((x) => !x.payment_due))
      groups.set(s.plan, [...(groups.get(s.plan) ?? []), s]);
    const byPlan = [...groups.entries()]
      .map(([plan, list]) => ({
        plan,
        count: list.length,
        price: PLAN_PRICING[plan] ?? 0,
        mrr_contribution: list.length * (PLAN_PRICING[plan] ?? 0),
      }))
      .sort((a, b) => b.mrr_contribution - a.mrr_contribution);
    const mrr = byPlan.reduce((n, p) => n + p.mrr_contribution, 0);
    const col = schoolsTable.plan_expires_at;
    const expiring = await this.db.query.schools.findMany({
      where: and(
        BILLED_SCHOOL,
        isNotNull(col),
        dateCmp(col, '>=', new Date()),
        dateCmp(col, '<=', new Date(Date.now() + 30 * 86_400_000)),
      ),
      orderBy: [asc(col)],
      columns: {
        id: true,
        slug: true,
        name: true,
        plan: true,
        plan_expires_at: true,
      },
    });
    const byStatus = (st: string) => all.filter((s) => s.status === st).length;
    // Not in legacy (2026-11-29): the enterprise revenue view.
    // Paid plans whose end date has passed still count in MRR (as in legacy); they are listed as at risk.
    const now = Date.now();
    const lapsed = all
      .filter(
        (s) =>
          (PLAN_PRICING[s.plan] ?? 0) > 0 &&
          s.plan_expires_at &&
          s.plan_expires_at.getTime() < now,
      )
      .sort(
        (a, b) => a.plan_expires_at!.getTime() - b.plan_expires_at!.getTime(),
      )
      .map((s) => ({
        id: Number(s.id),
        slug: s.slug,
        name: s.name,
        plan: s.plan,
        plan_expires_at: s.plan_expires_at!.toISOString().slice(0, 10),
        mrr: PLAN_PRICING[s.plan] ?? 0,
      }));
    const expiringMrr = expiring.reduce(
      (n, s) => n + (PLAN_PRICING[s.plan] ?? 0),
      0,
    );
    // Individual (Bodhira Direct) plans: latest subscription per student, priced at the monthly list price.
    const subRows = (
      await this.db.execute<{
        plan: string;
        status: string;
        n: string;
      }>(sql`
      select l.plan, l.status, count(*)::text as n from (
        select distinct on (s.subscribable_id) s.plan, s.status
          from subscriptions as s where s.subscribable_type = ${USER_MORPH}
         order by s.subscribable_id, s.id desc) as l
       group by l.plan, l.status`)
    ).rows;
    const indiv = new Map<
      string,
      {
        plan: string;
        name: string;
        monthly: number;
        active: number;
        trialing: number;
      }
    >();
    for (const r of subRows) {
      const p = INDIVIDUAL_PLANS[r.plan];
      const row = indiv.get(r.plan) ?? {
        plan: r.plan,
        name: p?.name ?? r.plan,
        monthly: p?.monthly ?? 0,
        active: 0,
        trialing: 0,
      };
      if (r.status === 'active') row.active += Number(r.n);
      if (r.status === 'trialing') row.trialing += Number(r.n);
      indiv.set(r.plan, row);
    }
    const individual = [...indiv.values()].sort(
      (a, b) => b.active * b.monthly - a.active * a.monthly,
    );
    const individualMrr = individual.reduce(
      (n, p) => n + p.active * p.monthly,
      0,
    );
    // Money actually collected, last 12 months: institution payments and individual invoices (₹).
    const months = (
      await this.db.execute<{
        month: string;
        institutions: string;
        individuals: string;
      }>(sql`
      with m as (select to_char(date_trunc('month', now()) - (i || ' month')::interval, 'YYYY-MM') as month from generate_series(0, 11) as i)
      select m.month,
             coalesce((select sum(p.amount_paise) from payments as p where p.kind = 'school' and p.status in ('paid', 'captured', 'success') and to_char(p.created_at, 'YYYY-MM') = m.month), 0)::text as institutions,
             coalesce((select sum(v.total_paise) from invoices as v where v.user_id is not null and v.status = 'paid' and to_char(coalesce(v.paid_at, v.created_at), 'YYYY-MM') = m.month), 0)::text as individuals
        from m order by m.month`)
    ).rows;
    return {
      mrr,
      arr: mrr * 12,
      lapsed,
      lapsed_mrr: lapsed.reduce((n, s) => n + s.mrr, 0),
      expiring_mrr: expiringMrr,
      individual,
      individual_mrr: individualMrr,
      collected_12m: months.map((r) => ({
        month: r.month,
        institutions: Math.round(Number(r.institutions) / 100),
        individuals: Math.round(Number(r.individuals) / 100),
      })),
      by_plan: byPlan,
      by_status: {
        active: byStatus('active'),
        inactive: byStatus('inactive'),
        suspended: byStatus('suspended'),
      },
      expiring_soon: expiring.map((s) => toModel('schools', s)),
    };
  }

  async aiUsage() {
    const sessions = await this.db.$count(ai_chat_sessions);
    const messages = await this.db.$count(ai_chat_messages);
    const [{ tokens: sum }] = await this.db
      .select({ tokens: mySum(ai_chat_messages.tokens) })
      .from(ai_chat_messages);
    const tokens = sum ?? 0;
    const top = await this.db
      .select({ user_id: ai_chat_sessions.user_id, sessions: count() })
      .from(ai_chat_sessions)
      .groupBy(ai_chat_sessions.user_id)
      .orderBy(
        desc(count(ai_chat_sessions.user_id)),
        asc(ai_chat_sessions.user_id),
      )
      .limit(5);
    const people = await this.db
      .select({
        id: usersTable.id,
        name: usersTable.name,
        role: usersTable.role,
      })
      .from(usersTable)
      .where(
        inArray(
          usersTable.id,
          top.map((t) => t.user_id),
        ),
      )
      .orderBy(asc(usersTable.id));
    const byId = new Map(people.map((p) => [p.id, p]));

    const days = [];
    for (let i = 13; i >= 0; i--) {
      const date = dayAgo(i);
      days.push({
        date: monthDay(date),
        sessions: await this.db.$count(
          ai_chat_sessions,
          onDay(ai_chat_sessions.created_at, date),
        ),
        lessons: await this.db.$count(
          lesson_progress,
          onDay(lesson_progress.last_viewed_at, date),
        ),
        attempts: await this.db.$count(
          quiz_attempts,
          onDay(quiz_attempts.submitted_at, date),
        ),
      });
    }
    return {
      totals: {
        sessions,
        messages,
        tokens,
        avg_messages_per_session:
          sessions > 0 ? Math.round((messages / sessions) * 10) / 10 : 0,
      },
      top_users: top.map((t) => ({
        name: byId.get(t.user_id)?.name ?? 'Unknown',
        role: byId.get(t.user_id)?.role ?? null,
        sessions: t.sessions,
      })),
      engagement_14d: days,
    };
  }

  /**
   * SuperAdminService::systemHealth, for this stack: the same response shape,
   * checking what the Node app depends on (database, cache, queue and file storage).
   * not in legacy: the rate-limit store and mail checks, and the `runtime`,
   * `database`, `queue` and `integrations` blocks (2026-11-29). Never a secret.
   */
  async health() {
    const checks: {
      name: string;
      status: string;
      detail: string | null;
      latency_ms: number | null;
    }[] = [];
    const t0 = performance.now();
    try {
      const { rows } = await this.db.execute<{ db: string }>(
        sql`select current_database() as db`,
      );
      const [row] = rows;
      checks.push({
        name: 'PostgreSQL Database',
        status: 'healthy',
        detail: row?.db ?? null,
        latency_ms: Math.round((performance.now() - t0) * 10) / 10,
      });
    } catch (e) {
      checks.push({
        name: 'PostgreSQL Database',
        status: 'down',
        detail: String(e),
        latency_ms: null,
      });
    }
    const ms = (t: number) => Math.round((performance.now() - t) * 10) / 10;
    const prod = process.env.NODE_ENV === 'production';
    // Cache: put/get/forget on the database cache table (legacy's cache store).
    const tc = performance.now();
    try {
      const key = `bodhira-cache-health:${randomBytes(4).toString('hex')}`;
      await this.db.insert(cacheTable).values({
        key,
        value: 's:1:"1";',
        expiration: BigInt(Math.floor(Date.now() / 1000) + 5),
      });
      const row = await this.db.query.cache.findFirst({
        where: eq(cacheTable.key, key),
      });
      await this.db.delete(cacheTable).where(eq(cacheTable.key, key));
      checks.push({
        name: 'Cache',
        status: row?.value === 's:1:"1";' ? 'healthy' : 'degraded',
        detail: 'database',
        latency_ms: ms(tc),
      });
    } catch (e) {
      checks.push({
        name: 'Cache',
        status: 'down',
        detail: String(e),
        latency_ms: null,
      });
    }
    // Queue: BullMQ with REDIS_URL, else jobs run inline in the API process.
    let queue: Record<string, number> | null = null;
    if (this.jobs.queued) {
      const tq = performance.now();
      try {
        queue = (await this.jobs.counts()) ?? null;
        checks.push({
          name: 'Queue',
          status: queue && queue.failed > 0 ? 'degraded' : 'healthy',
          detail: `redis · ${queue?.waiting ?? 0} waiting, ${queue?.failed ?? 0} failed`,
          latency_ms: ms(tq),
        });
      } catch (e) {
        checks.push({
          name: 'Queue',
          status: 'down',
          detail: e instanceof Error ? e.message : String(e),
          latency_ms: null,
        });
      }
    } else {
      checks.push({
        name: 'Queue',
        status: 'healthy',
        detail: 'inline (no REDIS_URL): jobs run in the API process',
        latency_ms: null,
      });
    }
    // Rate-limit store: Redis shared by all instances, else per-instance memory.
    const redis = redisThrottlerStorage();
    if (redis) {
      try {
        checks.push({
          name: 'Rate-limit store',
          status: 'healthy',
          detail: 'redis (shared)',
          latency_ms: await redis.ping(),
        });
      } catch (e) {
        checks.push({
          name: 'Rate-limit store',
          status: 'degraded',
          detail: `redis unreachable, counting in memory: ${e instanceof Error ? e.message : String(e)}`,
          latency_ms: null,
        });
      }
    } else {
      checks.push({
        name: 'Rate-limit store',
        status: prod ? 'degraded' : 'healthy',
        detail: 'in memory, per instance (no REDIS_URL)',
        latency_ms: null,
      });
    }
    // Mail: only a complete SMTP or SES configuration sends in production.
    try {
      const m = await this.mail.view();
      const ses = m.mailer === 'ses' && !!m.region; // not in legacy (2026-12-06)
      const smtp = (m.mailer === 'smtp' && !!m.host) || ses;
      checks.push({
        name: 'Mail',
        status: smtp || !prod ? 'healthy' : 'degraded',
        detail: ses
          ? `ses · ${m.region}`
          : smtp
            ? `smtp · ${m.host}:${m.port ?? ''}`
            : `${m.mailer} mailer (mail is not sent)`,
        latency_ms: null,
      });
    } catch (e) {
      checks.push({
        name: 'Mail',
        status: 'down',
        detail: String(e),
        latency_ms: null,
      });
    }
    try {
      const cfg = await this.storage.config();
      checks.push({
        name: 'Storage',
        status: 'healthy',
        detail: `${cfg.account_id ? 'R2' : 'S3'} bucket ${cfg.bucket ?? ''}`,
        latency_ms: null,
      });
    } catch (e) {
      checks.push({
        name: 'Storage',
        status: 'down',
        detail: e instanceof Error ? e.message : String(e),
        latency_ms: null,
      });
    }
    const overall = checks.every((c) => c.status === 'healthy')
      ? 'healthy'
      : checks.some((c) => c.status === 'down')
        ? 'down'
        : 'degraded';
    const mem = process.memoryUsage();
    return {
      overall,
      checks,
      environment: process.env.NODE_ENV ?? 'production',
      node_version: process.version,
      app_url: process.env.WEB_URL ?? null,
      checked_at: iso8601(new Date()),
      runtime: {
        uptime_s: Math.round(process.uptime()),
        started_at: iso8601(new Date(Date.now() - process.uptime() * 1000)),
        platform: `${process.platform} ${process.arch}`,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        cpus: os.cpus().length,
        load_avg: os.loadavg().map((n) => Math.round(n * 100) / 100),
        memory: {
          rss: mem.rss,
          heap_used: mem.heapUsed,
          heap_total: mem.heapTotal,
          system_total: os.totalmem(),
          system_free: os.freemem(),
        },
      },
      database: await this.databaseInfo(),
      queue,
      integrations: await Promise.all(
        PROVIDER_NAMES.map(async (p) => {
          const v = await this.integrations.view(p);
          return {
            provider: p,
            configured: v.configured,
            updated_at: v.updated_at,
          };
        }),
      ),
    };
  }

  /** not in legacy: PostgreSQL facts for the health page (null when a query is refused). */
  private async databaseInfo() {
    const one = async <T>(q: SQL): Promise<T | null> => {
      try {
        return ((await this.db.execute(q)).rows[0] as T) ?? null;
      } catch {
        return null;
      }
    };
    const info = await one<{
      version: string;
      size: string;
      started: string;
      connections: string;
      max_connections: string;
    }>(sql`
      select current_setting('server_version') as version,
             pg_database_size(current_database())::text as size,
             to_char(pg_postmaster_start_time() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as started,
             (select count(*) from pg_stat_activity where datname = current_database())::text as connections,
             current_setting('max_connections') as max_connections`);
    const mig = await one<{ applied: string; last_at: string | null }>(sql`
      select count(*)::text as applied, max(created_at)::text as last_at from drizzle.__drizzle_migrations`);
    let tables: { name: string; rows: number; bytes: number }[];
    try {
      tables = (
        await this.db.execute<{
          name: string;
          rows: string;
          bytes: string;
        }>(sql`
          select relname as name, n_live_tup::text as rows, pg_total_relation_size(relid)::text as bytes
            from pg_stat_user_tables order by pg_total_relation_size(relid) desc, relname limit 10`)
      ).rows.map((r) => ({
        name: r.name,
        rows: Number(r.rows),
        bytes: Number(r.bytes),
      }));
    } catch {
      tables = [];
    }
    return {
      version: info?.version ?? null,
      size_bytes: info ? Number(info.size) : null,
      started_at: info?.started ?? null,
      connections: info ? Number(info.connections) : null,
      max_connections: info ? Number(info.max_connections) : null,
      migrations_applied: mig ? Number(mig.applied) : null,
      last_migration_at: mig?.last_at
        ? iso8601(new Date(Number(mig.last_at)))
        : null,
      tables,
    };
  }
}
