import { and, desc, eq, gte, inArray, sql } from 'drizzle-orm';
import { iso8601 } from '../common/http/laravel';
import type { Db } from '../db/db';
import { outer } from '../db/helpers';

import {
  ai_chat_messages,
  ai_chat_sessions,
  assignment_submissions,
  assignments,
  attendance,
  class_student,
  class_subject,
  classes,
  lesson_progress,
  lessons,
  live_classes,
  parent_student,
  quiz_attempts,
  quizzes,
  subjects,
  users,
} from '../db/schema';
import type { users as User } from '../db/types';
import { classLabel } from '../teacher/teacher.service';

const DAY = 86_400_000;
const pct = (n: number, total: number) =>
  total > 0 ? Math.round((n / total) * 100) : null;
const attemptPct = sql<number>`case when ${quiz_attempts.total_marks} > 0 then (${quiz_attempts.score}::float8 / ${quiz_attempts.total_marks}) * 100 else 0 end`;
const ymd = (d: Date) => d.toISOString().slice(0, 10);
/** Midnight UTC 29 days ago: the first day of a 30-day series. */
const seriesStart = () => {
  const d = new Date(Date.now() - 29 * DAY);
  d.setUTCHours(0, 0, 0, 0);
  return d;
};
/** 30 days of counts from grouped `{ d: 'YYYY-MM-DD', n }` rows, one row set per key. */
function series<K extends string>(
  start: Date,
  sets: Record<K, { d: string; n: number }[]>,
) {
  const maps = Object.entries(sets).map(
    ([k, rows]) =>
      [
        k,
        new Map((rows as { d: string; n: number }[]).map((r) => [r.d, r.n])),
      ] as const,
  );
  return Array.from({ length: 30 }, (_, i) => {
    const date = ymd(new Date(start.getTime() + i * DAY));
    return {
      date,
      ...Object.fromEntries(maps.map(([k, m]) => [k, m.get(date) ?? 0])),
    } as { date: string } & Record<K, number>;
  });
}
const perDay = (col: Parameters<typeof sql>[1]) =>
  sql<string>`to_char(${col}, 'YYYY-MM-DD')`;

/**
 * not in legacy (2026-11-29): GET /admin/users/:user/insights, the profile page's
 * summary for one account. Students: learning, quizzes, attendance, coursework and the
 * AI tutor. Teachers: classes and workload. Parents: each child at a glance.
 */
export async function userInsights(db: Db, u: User) {
  const base = {
    last_login_at: iso8601(u.last_login_at),
    created_at: iso8601(u.created_at),
  };
  if (u.role === 'student')
    return { ...base, student: await student(db, u.id) };
  if (u.role === 'teacher')
    return { ...base, teacher: await teacher(db, u.id) };
  if (u.role === 'parent') return { ...base, parent: await parent(db, u.id) };
  return base;
}

async function student(db: Db, id: bigint) {
  const since30 = new Date(Date.now() - 29 * DAY);
  since30.setUTCHours(0, 0, 0, 0);
  const classIds = db
    .select({ id: class_student.class_id })
    .from(class_student)
    .where(eq(class_student.student_id, id));

  const [
    cls,
    lessonRow,
    quizRow,
    recent,
    att,
    asg,
    sub,
    ai,
    lessonDays,
    quizDays,
    recentLessons,
  ] = await Promise.all([
    db
      .select({
        id: classes.id,
        slug: classes.slug,
        grade: classes.grade,
        section: classes.section,
        subjects: sql<number>`(select count(*)::int from ${class_subject} where ${class_subject.class_id} = ${outer('classes', 'id')})`,
        teacher: sql<
          string | null
        >`(select name from ${users} where ${users.id} = ${outer('classes', 'class_teacher_id')})`,
      })
      .from(classes)
      .where(inArray(classes.id, classIds))
      .orderBy(classes.grade, classes.section),
    db
      .select({
        completed: sql<number>`(count(*) filter (where ${lesson_progress.status} = 'completed'))::int`,
        in_progress: sql<number>`(count(*) filter (where ${lesson_progress.status} <> 'completed'))::int`,
        seconds: sql<number>`coalesce(sum(${lesson_progress.watched_seconds}), 0)::int`,
      })
      .from(lesson_progress)
      .where(eq(lesson_progress.student_id, id)),
    db
      .select({
        attempts: sql<number>`count(*)::int`,
        avg: sql<number | null>`round(avg(${attemptPct}))::int`,
        best: sql<number | null>`round(max(${attemptPct}))::int`,
        passed: sql<number>`(count(*) filter (where ${quiz_attempts.score} >= ${quizzes.pass_marks}))::int`,
      })
      .from(quiz_attempts)
      .innerJoin(quizzes, eq(quizzes.id, quiz_attempts.quiz_id))
      .where(
        and(
          eq(quiz_attempts.student_id, id),
          eq(quiz_attempts.status, 'submitted'),
        ),
      ),
    db
      .select({
        id: quiz_attempts.id,
        quiz: quizzes.title,
        subject: subjects.name,
        percent: sql<number>`round(${attemptPct})::int`,
        passed: sql<boolean>`${quiz_attempts.score} >= ${quizzes.pass_marks}`,
        submitted_at: quiz_attempts.submitted_at,
      })
      .from(quiz_attempts)
      .innerJoin(quizzes, eq(quizzes.id, quiz_attempts.quiz_id))
      .leftJoin(subjects, eq(subjects.id, quizzes.subject_id))
      .where(
        and(
          eq(quiz_attempts.student_id, id),
          eq(quiz_attempts.status, 'submitted'),
        ),
      )
      .orderBy(desc(quiz_attempts.submitted_at), desc(quiz_attempts.id))
      .limit(5),
    db
      .select({ status: attendance.status, n: sql<number>`count(*)::int` })
      .from(attendance)
      .where(and(eq(attendance.student_id, id), gte(attendance.date, since30)))
      .groupBy(attendance.status),
    db
      .select({
        assigned: sql<number>`count(*)::int`,
        overdue: sql<number>`(count(*) filter (where ${assignments.due_date} < now()))::int`,
      })
      .from(assignments)
      .where(
        and(
          inArray(assignments.class_id, classIds),
          eq(assignments.is_published, true),
        ),
      ),
    db
      .select({
        submitted: sql<number>`count(*)::int`,
        graded: sql<number>`(count(*) filter (where ${assignment_submissions.graded_at} is not null))::int`,
        late_submitted: sql<number>`(count(*) filter (where ${assignment_submissions.submitted_at} > ${assignments.due_date}))::int`,
        avg: sql<
          number | null
        >`round(avg(case when ${assignment_submissions.score} is not null and ${assignments.max_marks} > 0 then ${assignment_submissions.score}::float8 / ${assignments.max_marks} * 100 end))::int`,
        on_overdue: sql<number>`(count(*) filter (where ${assignments.due_date} < now()))::int`,
      })
      .from(assignment_submissions)
      .innerJoin(
        assignments,
        eq(assignments.id, assignment_submissions.assignment_id),
      )
      .where(
        and(
          eq(assignment_submissions.student_id, id),
          sql`${assignment_submissions.submitted_at} is not null`,
        ),
      ),
    db
      .select({
        sessions: sql<number>`count(distinct ${ai_chat_sessions.id})::int`,
        questions: sql<number>`(count(${ai_chat_messages.id}) filter (where ${ai_chat_messages.role} = 'user' and ${ai_chat_messages.created_at} >= ${since30}))::int`,
      })
      .from(ai_chat_sessions)
      .leftJoin(
        ai_chat_messages,
        eq(ai_chat_messages.session_id, ai_chat_sessions.id),
      )
      .where(eq(ai_chat_sessions.user_id, id)),
    db
      .select({
        d: sql<string>`to_char(${lesson_progress.completed_at}, 'YYYY-MM-DD')`,
        n: sql<number>`count(*)::int`,
      })
      .from(lesson_progress)
      .where(
        and(
          eq(lesson_progress.student_id, id),
          eq(lesson_progress.status, 'completed'),
          gte(lesson_progress.completed_at, since30),
        ),
      )
      .groupBy(sql`1`),
    db
      .select({
        d: sql<string>`to_char(${quiz_attempts.submitted_at}, 'YYYY-MM-DD')`,
        n: sql<number>`count(*)::int`,
      })
      .from(quiz_attempts)
      .where(
        and(
          eq(quiz_attempts.student_id, id),
          eq(quiz_attempts.status, 'submitted'),
          gte(quiz_attempts.submitted_at, since30),
        ),
      )
      .groupBy(sql`1`),
    db
      .select({
        id: lessons.id,
        title: lessons.title,
        status: lesson_progress.status,
        progress: lesson_progress.progress_percent,
        at: sql<Date | null>`coalesce(${lesson_progress.completed_at}, ${lesson_progress.last_viewed_at}, ${lesson_progress.updated_at})`,
      })
      .from(lesson_progress)
      .innerJoin(lessons, eq(lessons.id, lesson_progress.lesson_id))
      .where(eq(lesson_progress.student_id, id))
      .orderBy(
        sql`coalesce(${lesson_progress.completed_at}, ${lesson_progress.last_viewed_at}, ${lesson_progress.updated_at}) desc nulls last`,
      )
      .limit(5),
  ]);

  const byStatus = Object.fromEntries(
    att.map((a) => [a.status, a.n]),
  ) as Record<string, number>;
  const attTotal = att.reduce((n, a) => n + a.n, 0);
  const present = (byStatus.present ?? 0) + (byStatus.late ?? 0);
  const q = quizRow[0];
  const s = sub[0];
  const a = asg[0];
  const [ld, qd] = [
    new Map(lessonDays.map((r) => [r.d, r.n])),
    new Map(quizDays.map((r) => [r.d, r.n])),
  ];
  return {
    classes: cls.map((c) => ({
      id: c.id,
      slug: c.slug,
      label: classLabel(c),
      subjects: c.subjects,
      class_teacher: c.teacher,
    })),
    lessons: {
      completed: lessonRow[0].completed,
      in_progress: lessonRow[0].in_progress,
      watch_minutes: Math.round(lessonRow[0].seconds / 60),
    },
    quizzes: {
      attempts: q.attempts,
      avg_percent: q.avg,
      best_percent: q.best,
      pass_percent: pct(q.passed, q.attempts),
    },
    recent_attempts: recent.map((r) => ({
      ...r,
      submitted_at: iso8601(r.submitted_at),
    })),
    recent_lessons: recentLessons.map((l) => ({
      ...l,
      at: l.at ? iso8601(new Date(l.at)) : null,
    })),
    attendance_30d: {
      percent: pct(present, attTotal),
      present: byStatus.present ?? 0,
      late: byStatus.late ?? 0,
      absent: byStatus.absent ?? 0,
      excused: byStatus.excused ?? 0,
      marked: attTotal,
    },
    assignments: {
      assigned: a.assigned,
      submitted: s.submitted,
      graded: s.graded,
      // Past their due date with nothing handed in.
      missing: Math.max(0, a.overdue - s.on_overdue),
      late: s.late_submitted,
      avg_score_percent: s.avg,
    },
    ai_tutor: {
      sessions: ai[0]?.sessions ?? 0,
      questions_30d: ai[0]?.questions ?? 0,
    },
    activity_30d: Array.from({ length: 30 }, (_, k) => {
      const d = ymd(new Date(since30.getTime() + k * DAY));
      return { date: d, lessons: ld.get(d) ?? 0, quizzes: qd.get(d) ?? 0 };
    }),
  };
}

async function teacher(db: Db, id: bigint) {
  const taught = db
    .selectDistinct({ id: classes.id })
    .from(classes)
    .leftJoin(class_subject, eq(class_subject.class_id, classes.id))
    .where(
      sql`${classes.class_teacher_id} = ${id} or ${class_subject.teacher_id} = ${id}`,
    );
  const [cls, asg, quizCount, live] = await Promise.all([
    db
      .select({
        id: classes.id,
        slug: classes.slug,
        grade: classes.grade,
        section: classes.section,
        is_class_teacher: sql<boolean>`${classes.class_teacher_id} = ${id}`,
        students: sql<number>`(select count(*)::int from ${class_student} where ${class_student.class_id} = ${outer('classes', 'id')})`,
        subjects: sql<
          string[]
        >`coalesce((select json_agg(s.name order by s.name) from ${class_subject} cs join ${subjects} s on s.id = cs.subject_id where cs.class_id = ${outer('classes', 'id')} and cs.teacher_id = ${id}), '[]'::json)`,
      })
      .from(classes)
      .where(inArray(classes.id, taught))
      .orderBy(classes.grade, classes.section),
    db
      .select({
        created: sql<number>`count(distinct ${assignments.id})::int`,
        published: sql<number>`(count(distinct ${assignments.id}) filter (where ${assignments.is_published}))::int`,
        submissions: sql<number>`count(${assignment_submissions.id})::int`,
        pending: sql<number>`(count(${assignment_submissions.id}) filter (where ${assignment_submissions.submitted_at} is not null and ${assignment_submissions.graded_at} is null))::int`,
      })
      .from(assignments)
      .leftJoin(
        assignment_submissions,
        eq(assignment_submissions.assignment_id, assignments.id),
      )
      .where(eq(assignments.teacher_id, id)),
    db.$count(quizzes, eq(quizzes.created_by, id)),
    db
      .select({
        upcoming: sql<number>`(count(*) filter (where ${live_classes.scheduled_at} >= now()))::int`,
        held: sql<number>`(count(*) filter (where ${live_classes.scheduled_at} < now()))::int`,
      })
      .from(live_classes)
      .where(eq(live_classes.host_id, id)),
  ]);
  return {
    classes: cls.map((c) => ({
      id: c.id,
      slug: c.slug,
      label: classLabel(c),
      is_class_teacher: c.is_class_teacher,
      students: c.students,
      subjects: c.subjects,
    })),
    students: cls.reduce((n, c) => n + c.students, 0),
    assignments: asg[0],
    quizzes_created: quizCount,
    live_classes: live[0],
    ...(await teacherActivity(db, id)),
  };
}

/** A teacher's last 30 days (marking and new assignments) and latest hand-ins. */
async function teacherActivity(db: Db, id: bigint) {
  const start = seriesStart();
  const [graded, created, recent] = await Promise.all([
    db
      .select({
        d: perDay(assignment_submissions.graded_at),
        n: sql<number>`count(*)::int`,
      })
      .from(assignment_submissions)
      .where(
        and(
          eq(assignment_submissions.graded_by, id),
          gte(assignment_submissions.graded_at, start),
        ),
      )
      .groupBy(sql`1`),
    db
      .select({
        d: perDay(assignments.created_at),
        n: sql<number>`count(*)::int`,
      })
      .from(assignments)
      .where(
        and(eq(assignments.teacher_id, id), gte(assignments.created_at, start)),
      )
      .groupBy(sql`1`),
    db
      .select({
        id: assignment_submissions.id,
        student: users.name,
        assignment: assignments.title,
        submitted_at: assignment_submissions.submitted_at,
        graded: sql<boolean>`${assignment_submissions.graded_at} is not null`,
        score: assignment_submissions.score,
        max_marks: assignments.max_marks,
      })
      .from(assignment_submissions)
      .innerJoin(
        assignments,
        eq(assignments.id, assignment_submissions.assignment_id),
      )
      .innerJoin(users, eq(users.id, assignment_submissions.student_id))
      .where(
        and(
          eq(assignments.teacher_id, id),
          sql`${assignment_submissions.submitted_at} is not null`,
        ),
      )
      .orderBy(desc(assignment_submissions.submitted_at))
      .limit(5),
  ]);
  return {
    activity_30d: series(start, { graded, assignments: created }),
    recent_submissions: recent.map((r) => ({
      ...r,
      submitted_at: iso8601(r.submitted_at),
    })),
  };
}

async function parent(db: Db, id: bigint) {
  const since30 = new Date(Date.now() - 30 * DAY);
  const kids = await db
    .select({
      id: users.id,
      public_id: users.public_id,
      name: users.name,
      grade: users.grade,
      status: users.status,
      last_login_at: users.last_login_at,
      relation: parent_student.relation,
      avg: sql<
        number | null
      >`(select round(avg(case when qa.total_marks > 0 then qa.score::float8 / qa.total_marks * 100 else 0 end))::int from ${quiz_attempts} qa where qa.student_id = ${outer('users', 'id')} and qa.status = 'submitted')`,
      lessons: sql<number>`(select count(*)::int from ${lesson_progress} lp where lp.student_id = ${outer('users', 'id')} and lp.status = 'completed')`,
      att_total: sql<number>`(select count(*)::int from ${attendance} a where a.student_id = ${outer('users', 'id')} and a.date >= ${since30})`,
      att_present: sql<number>`(select count(*)::int from ${attendance} a where a.student_id = ${outer('users', 'id')} and a.date >= ${since30} and a.status in ('present', 'late'))`,
    })
    .from(parent_student)
    .innerJoin(users, eq(users.id, parent_student.student_id))
    .where(eq(parent_student.parent_id, id))
    .orderBy(users.name);
  return {
    children: kids.map((k) => ({
      id: k.id,
      public_id: k.public_id,
      name: k.name,
      grade: k.grade,
      status: k.status,
      relation: k.relation,
      last_login_at: iso8601(k.last_login_at),
      avg_quiz_percent: k.avg,
      lessons_completed: k.lessons,
      attendance_30d_percent: pct(k.att_present, k.att_total),
    })),
    ...(await childrenActivity(
      db,
      kids.map((k) => k.id),
    )),
  };
}

/** The children's learning over the last 30 days and their latest quiz results. */
async function childrenActivity(db: Db, ids: bigint[]) {
  const start = seriesStart();
  if (!ids.length)
    return {
      activity_30d: series(start, { lessons: [], quizzes: [] }),
      recent_attempts: [],
    };
  const [les, qz, recent] = await Promise.all([
    db
      .select({
        d: perDay(lesson_progress.completed_at),
        n: sql<number>`count(*)::int`,
      })
      .from(lesson_progress)
      .where(
        and(
          inArray(lesson_progress.student_id, ids),
          eq(lesson_progress.status, 'completed'),
          gte(lesson_progress.completed_at, start),
        ),
      )
      .groupBy(sql`1`),
    db
      .select({
        d: perDay(quiz_attempts.submitted_at),
        n: sql<number>`count(*)::int`,
      })
      .from(quiz_attempts)
      .where(
        and(
          inArray(quiz_attempts.student_id, ids),
          eq(quiz_attempts.status, 'submitted'),
          gte(quiz_attempts.submitted_at, start),
        ),
      )
      .groupBy(sql`1`),
    db
      .select({
        id: quiz_attempts.id,
        child: users.name,
        quiz: quizzes.title,
        percent: sql<number>`round(${attemptPct})::int`,
        passed: sql<boolean>`${quiz_attempts.score} >= ${quizzes.pass_marks}`,
        submitted_at: quiz_attempts.submitted_at,
      })
      .from(quiz_attempts)
      .innerJoin(quizzes, eq(quizzes.id, quiz_attempts.quiz_id))
      .innerJoin(users, eq(users.id, quiz_attempts.student_id))
      .where(
        and(
          inArray(quiz_attempts.student_id, ids),
          eq(quiz_attempts.status, 'submitted'),
        ),
      )
      .orderBy(desc(quiz_attempts.submitted_at), desc(quiz_attempts.id))
      .limit(5),
  ]);
  return {
    activity_30d: series(start, { lessons: les, quizzes: qz }),
    recent_attempts: recent.map((r) => ({
      ...r,
      submitted_at: iso8601(r.submitted_at),
    })),
  };
}
