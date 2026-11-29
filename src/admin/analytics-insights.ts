import {
  and,
  eq,
  gte,
  inArray,
  isNotNull,
  sql,
  type AnyColumn,
  type SQL,
  type SQLWrapper,
} from 'drizzle-orm';
import type { Db } from '../db/db';
import { outer } from '../db/helpers';

import {
  ai_chat_messages,
  ai_chat_sessions,
  assignment_submissions,
  assignments,
  class_student,
  classes,
  lesson_progress,
  quiz_attempts,
  quizzes,
  subjects,
  users,
} from '../db/schema';

/** The school's students as an id subquery (AdminService.schoolStudents). */
type StudentIds = SQLWrapper;

const DAY = 86_400_000;
const pct = (n: number, total: number) =>
  total > 0 ? Math.round((n / total) * 100) : 0;
/** A submitted attempt's score as a percentage (0 when the quiz has no marks). */
const attemptPct = sql<number>`case when ${quiz_attempts.total_marks} > 0 then (${quiz_attempts.score}::float8 / ${quiz_attempts.total_marks}) * 100 else 0 end`;

/**
 * not in legacy (2026-11-29): the institution analytics beyond legacy's three blocks.
 * Covers 30-day activity, engagement, subjects, assignments, the AI tutor and student
 * standings. Days are UTC, like attendance_trend.
 */
export async function analyticsInsights(
  db: Db,
  students: StudentIds,
  classScope: SQL,
) {
  const today = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`);
  const since = new Date(today.getTime() - 29 * DAY);
  const now = Date.now();
  const submitted = and(
    inArray(quiz_attempts.student_id, students),
    eq(quiz_attempts.status, 'submitted'),
  )!;
  const day = (col: AnyColumn) => sql<string>`to_char(${col}, 'YYYY-MM-DD')`;

  const [
    lessonDays,
    quizDays,
    aiDays,
    engagement,
    subjectRows,
    assignmentRow,
    submissionRow,
    aiRow,
    standings,
  ] = await Promise.all([
    db
      .select({
        d: day(lesson_progress.completed_at),
        n: sql<number>`count(*)::int`,
      })
      .from(lesson_progress)
      .where(
        and(
          inArray(lesson_progress.student_id, students),
          eq(lesson_progress.status, 'completed'),
          gte(lesson_progress.completed_at, since),
        ),
      )
      .groupBy(sql`1`),
    db
      .select({
        d: day(quiz_attempts.submitted_at),
        n: sql<number>`count(*)::int`,
      })
      .from(quiz_attempts)
      .where(and(submitted, gte(quiz_attempts.submitted_at, since)))
      .groupBy(sql`1`),
    db
      .select({
        d: day(ai_chat_messages.created_at),
        n: sql<number>`count(*)::int`,
      })
      .from(ai_chat_messages)
      .innerJoin(
        ai_chat_sessions,
        eq(ai_chat_sessions.id, ai_chat_messages.session_id),
      )
      .where(
        and(
          inArray(ai_chat_sessions.user_id, students),
          eq(ai_chat_messages.role, 'user'),
          gte(ai_chat_messages.created_at, since),
        ),
      )
      .groupBy(sql`1`),
    db
      .select({
        total: sql<number>`count(*)::int`,
        active_7d: sql<number>`(count(*) filter (where ${users.last_login_at} >= ${new Date(now - 7 * DAY)}))::int`,
        active_30d: sql<number>`(count(*) filter (where ${users.last_login_at} >= ${new Date(now - 30 * DAY)}))::int`,
        never: sql<number>`(count(*) filter (where ${users.last_login_at} is null))::int`,
      })
      .from(users)
      .where(inArray(users.id, students)),
    db
      .select({
        id: subjects.id,
        name: subjects.name,
        attempts: sql<number>`count(*)::int`,
        avg: sql<number>`round(avg(${attemptPct}))::int`,
        passed: sql<number>`(count(*) filter (where ${quiz_attempts.score} >= ${quizzes.pass_marks}))::int`,
      })
      .from(quiz_attempts)
      .innerJoin(quizzes, eq(quizzes.id, quiz_attempts.quiz_id))
      .innerJoin(subjects, eq(subjects.id, quizzes.subject_id))
      .where(submitted)
      .groupBy(subjects.id, subjects.name)
      .orderBy(sql`count(*) desc`)
      .limit(8),
    db
      .select({
        total: sql<number>`count(*)::int`,
        published: sql<number>`(count(*) filter (where ${assignments.is_published}))::int`,
        overdue: sql<number>`(count(*) filter (where ${assignments.is_published} and ${assignments.due_date} < now()))::int`,
        // Students expected to hand in: each published assignment × its class size.
        expected: sql<number>`coalesce(sum((select count(*) from ${class_student} where ${class_student.class_id} = ${outer('assignments', 'class_id')})) filter (where ${assignments.is_published}), 0)::int`,
      })
      .from(assignments)
      .where(
        inArray(
          assignments.class_id,
          db.select({ id: classes.id }).from(classes).where(classScope),
        ),
      ),
    db
      .select({
        submitted: sql<number>`count(*)::int`,
        graded: sql<number>`(count(*) filter (where ${assignment_submissions.graded_at} is not null))::int`,
      })
      .from(assignment_submissions)
      .innerJoin(
        assignments,
        eq(assignments.id, assignment_submissions.assignment_id),
      )
      .where(
        and(
          inArray(
            assignments.class_id,
            db.select({ id: classes.id }).from(classes).where(classScope),
          ),
          isNotNull(assignment_submissions.submitted_at),
        ),
      ),
    db
      .select({
        sessions: sql<number>`count(distinct ${ai_chat_sessions.id})::int`,
        students: sql<number>`count(distinct ${ai_chat_sessions.user_id})::int`,
      })
      .from(ai_chat_sessions)
      .where(
        and(
          inArray(ai_chat_sessions.user_id, students),
          gte(ai_chat_sessions.created_at, since),
        ),
      ),
    db
      .select({
        id: users.id,
        name: users.name,
        attempts: sql<number>`count(*)::int`,
        avg: sql<number>`round(avg(${attemptPct}))::int`,
      })
      .from(quiz_attempts)
      .innerJoin(users, eq(users.id, quiz_attempts.student_id))
      .where(submitted)
      .groupBy(users.id, users.name),
  ]);

  const byDay = (rows: { d: string; n: number }[]) =>
    new Map(rows.map((r) => [r.d, r.n]));
  const [l, q, a] = [byDay(lessonDays), byDay(quizDays), byDay(aiDays)];
  const activity = Array.from({ length: 30 }, (_, k) => {
    const d = new Date(since.getTime() + k * DAY).toISOString().slice(0, 10);
    return {
      date: d,
      lessons: l.get(d) ?? 0,
      quizzes: q.get(d) ?? 0,
      ai_questions: a.get(d) ?? 0,
    };
  });

  // Lessons completed per student for the standings (one grouped query over the same students).
  const ids = standings.map((s) => s.id);
  const lessonsDone = new Map(
    ids.length
      ? (
          await db
            .select({
              id: lesson_progress.student_id,
              n: sql<number>`count(*)::int`,
            })
            .from(lesson_progress)
            .where(
              and(
                inArray(lesson_progress.student_id, ids),
                eq(lesson_progress.status, 'completed'),
              ),
            )
            .groupBy(lesson_progress.student_id)
        ).map((r) => [r.id, r.n] as const)
      : [],
  );
  const standing = (s: (typeof standings)[number]) => ({
    id: s.id,
    name: s.name,
    quiz_attempts: s.attempts,
    avg_quiz_percent: s.avg,
    lessons_completed: lessonsDone.get(s.id) ?? 0,
  });
  const ranked = [...standings].sort(
    (x, y) => y.avg - x.avg || y.attempts - x.attempts,
  );

  const e = engagement[0];
  const as = assignmentRow[0];
  const sub = submissionRow[0];
  return {
    activity_30d: activity,
    engagement: {
      students: e.total,
      active_7d: e.active_7d,
      active_30d: e.active_30d,
      never_signed_in: e.never,
      active_7d_percent: pct(e.active_7d, e.total),
    },
    subjects: subjectRows.map((s) => ({
      id: s.id,
      name: s.name,
      quiz_attempts: s.attempts,
      avg_quiz_percent: s.avg,
      pass_percent: pct(s.passed, s.attempts),
    })),
    assignments: {
      total: as.total,
      published: as.published,
      overdue: as.overdue,
      submissions: sub.submitted,
      graded: sub.graded,
      pending_grading: sub.submitted - sub.graded,
      submission_percent: pct(sub.submitted, as.expected),
    },
    ai_tutor: {
      sessions_30d: aiRow[0].sessions,
      students_30d: aiRow[0].students,
      questions_30d: activity.reduce((n, d) => n + d.ai_questions, 0),
    },
    top_students: ranked.slice(0, 5).map(standing),
    // Below half marks on average, weakest first.
    needs_attention: ranked
      .filter((s) => s.avg < 50)
      .reverse()
      .slice(0, 5)
      .map(standing),
  };
}
