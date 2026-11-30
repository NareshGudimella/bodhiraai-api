import { sql, type SQL } from 'drizzle-orm';
import { iso8601 } from '../common/http/laravel';
import type { Db } from '../db/db';
import { signedFileUrl } from '../storage/file-url';

/**
 * not in legacy (2026-11-29): the Academics pages' numbers (classes list, class page,
 * subjects list). Plain SQL with explicit table names: Drizzle prints columns inside
 * select-field subqueries unqualified, which once bound them to the wrong table.
 * Days are UTC dates, like the attendance trend on Analytics.
 */

const DAY = 86_400_000;
const pct = (n: number, total: number) =>
  total > 0 ? Math.round((n / total) * 100) : null;
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const ids = (list: bigint[]) =>
  sql.join(
    list.map((i) => sql`${i}`),
    sql`, `,
  );
const QUIZ_PCT = sql.raw(
  'case when qa.total_marks > 0 then qa.score::float8 / qa.total_marks * 100 else 0 end',
);

/** Per class, for the classes list: 30-day attendance, today's register, quiz average and open coursework. */
export async function classesOverview(db: Db, classIds: bigint[]) {
  const out = new Map<
    bigint,
    {
      attendance_30d_percent: number | null;
      marked_today: boolean;
      avg_quiz_percent: number | null;
      open_assignments: number;
      pending_grading: number;
      subjects_without_teacher: number;
    }
  >();
  if (!classIds.length) return out;
  const since = ymd(new Date(Date.now() - 29 * DAY));
  const today = ymd(new Date());
  const { rows } = await db.execute<{
    id: string;
    att_total: number;
    att_present: number;
    today: number;
    quiz: number | null;
    open: number;
    pending: number;
    untaught: number;
  }>(sql`
    select c.id::text,
      (select count(*)::int from attendance a where a.class_id = c.id and a.date >= ${since}) as att_total,
      (select count(*)::int from attendance a where a.class_id = c.id and a.date >= ${since} and a.status in ('present', 'late')) as att_present,
      (select count(*)::int from attendance a where a.class_id = c.id and a.date = ${today}) as today,
      (select round(avg(${QUIZ_PCT}))::int from quiz_attempts qa join class_student cs on cs.student_id = qa.student_id
         where cs.class_id = c.id and qa.status = 'submitted') as quiz,
      (select count(*)::int from assignments x where x.class_id = c.id and x.is_published and (x.due_date is null or x.due_date >= now())) as open,
      (select count(*)::int from assignment_submissions s join assignments x on x.id = s.assignment_id
         where x.class_id = c.id and s.submitted_at is not null and s.graded_at is null) as pending,
      (select count(*)::int from class_subject cs where cs.class_id = c.id and cs.teacher_id is null) as untaught
    from classes c where c.id in (${ids(classIds)})`);
  for (const r of rows)
    out.set(BigInt(r.id), {
      attendance_30d_percent: pct(r.att_present, r.att_total),
      marked_today: r.today > 0,
      avg_quiz_percent: r.quiz,
      open_assignments: r.open,
      pending_grading: r.pending,
      subjects_without_teacher: r.untaught,
    });
  return out;
}

/** One class in depth: attendance, each student's standing, subjects and coursework. */
export async function classInsights(db: Db, classId: bigint) {
  const since30 = ymd(new Date(Date.now() - 29 * DAY));
  const since14 = new Date(Date.now() - 13 * DAY);
  const [trend, students, subjects, assignments, totals] = await Promise.all([
    db.execute<{ d: string; total: number; present: number }>(sql`
      select to_char(a.date, 'YYYY-MM-DD') as d, count(*)::int as total,
             (count(*) filter (where a.status in ('present', 'late')))::int as present
        from attendance a where a.class_id = ${classId} and a.date >= ${ymd(since14)}
       group by 1`),
    db.execute<{
      id: string;
      public_id: string | null;
      name: string;
      avatar: string | null;
      status: string;
      roll_no: string | null;
      last_login_at: Date | null;
      att_total: number;
      att_present: number;
      quiz: number | null;
      attempts: number;
      lessons: number;
      parents: number;
      handed_in: number;
    }>(sql`
      select u.id::text, u.public_id, u.name, u.avatar, u.status, cs.roll_no, u.last_login_at,
        (select count(*)::int from attendance a where a.student_id = u.id and a.class_id = ${classId} and a.date >= ${since30}) as att_total,
        (select count(*)::int from attendance a where a.student_id = u.id and a.class_id = ${classId} and a.date >= ${since30} and a.status in ('present', 'late')) as att_present,
        (select round(avg(${QUIZ_PCT}))::int from quiz_attempts qa where qa.student_id = u.id and qa.status = 'submitted') as quiz,
        (select count(*)::int from quiz_attempts qa where qa.student_id = u.id and qa.status = 'submitted') as attempts,
        (select count(*)::int from lesson_progress lp where lp.student_id = u.id and lp.status = 'completed') as lessons,
        (select count(*)::int from parent_student ps where ps.student_id = u.id) as parents,
        (select count(*)::int from assignment_submissions s join assignments x on x.id = s.assignment_id
           where s.student_id = u.id and x.class_id = ${classId} and s.submitted_at is not null) as handed_in
      from class_student cs join users u on u.id = cs.student_id
      where cs.class_id = ${classId}
      order by cs.roll_no nulls last, u.name`),
    db.execute<{
      id: string;
      name: string;
      icon: string | null;
      color: string | null;
      teacher_id: string | null;
      teacher: string | null;
      chapters: number;
      lessons: number;
      quizzes: number;
      quiz: number | null;
      attempts: number;
    }>(sql`
      select s.id::text, s.name, s.icon, s.color, t.id::text as teacher_id, t.name as teacher,
        (select count(*)::int from chapters ch where ch.subject_id = s.id) as chapters,
        (select count(*)::int from lessons l join chapters ch on ch.id = l.chapter_id where ch.subject_id = s.id) as lessons,
        (select count(*)::int from quizzes q where q.subject_id = s.id and q.is_published) as quizzes,
        (select round(avg(${QUIZ_PCT}))::int from quiz_attempts qa join quizzes q on q.id = qa.quiz_id
           join class_student m on m.student_id = qa.student_id
          where q.subject_id = s.id and m.class_id = ${classId} and qa.status = 'submitted') as quiz,
        (select count(*)::int from quiz_attempts qa join quizzes q on q.id = qa.quiz_id
           join class_student m on m.student_id = qa.student_id
          where q.subject_id = s.id and m.class_id = ${classId} and qa.status = 'submitted') as attempts
      from class_subject cs join subjects s on s.id = cs.subject_id left join users t on t.id = cs.teacher_id
      where cs.class_id = ${classId}
      order by s.name`),
    db.execute<{
      id: string;
      slug: string | null;
      title: string;
      subject: string | null;
      due_date: Date | null;
      is_published: boolean;
      max_marks: number | null;
      submitted: number;
      graded: number;
    }>(sql`
      select x.id::text, x.slug, x.title, s.name as subject, x.due_date, x.is_published, x.max_marks,
        (select count(*)::int from assignment_submissions a where a.assignment_id = x.id and a.submitted_at is not null) as submitted,
        (select count(*)::int from assignment_submissions a where a.assignment_id = x.id and a.graded_at is not null) as graded
      from assignments x left join subjects s on s.id = x.subject_id
      where x.class_id = ${classId}
      order by x.due_date desc nulls last, x.id desc
      limit 8`),
    db.execute<{ published: number; overdue: number }>(sql`
      select (count(*) filter (where is_published))::int as published,
             (count(*) filter (where is_published and due_date < now()))::int as overdue
        from assignments where class_id = ${classId}`),
  ]);

  const byDay = new Map(trend.rows.map((r) => [r.d, r]));
  const att = trend.rows.reduce(
    (n, r) => ({ total: n.total + r.total, present: n.present + r.present }),
    { total: 0, present: 0 },
  );
  const rows = students.rows.map((s) => ({
    id: Number(s.id),
    public_id: s.public_id,
    name: s.name,
    avatar: signedFileUrl(s.avatar),
    status: s.status,
    roll_no: s.roll_no,
    last_login_at: iso8601(s.last_login_at ? new Date(s.last_login_at) : null),
    attendance_30d_percent: pct(s.att_present, s.att_total),
    avg_quiz_percent: s.quiz,
    quiz_attempts: s.attempts,
    lessons_completed: s.lessons,
    parents_count: s.parents,
    assignments_handed_in: s.handed_in,
  }));
  const quizAvgs = rows
    .map((r) => r.avg_quiz_percent)
    .filter((v): v is number => v !== null);
  const published = totals.rows[0]?.published ?? 0;
  const handedIn = assignments.rows.reduce((n, a) => n + a.submitted, 0);
  return {
    attendance_14d: Array.from({ length: 14 }, (_, k) => {
      const d = ymd(new Date(since14.getTime() + k * DAY));
      const r = byDay.get(d);
      return {
        date: d,
        marked: r?.total ?? 0,
        percent: r ? pct(r.present, r.total) : null,
      };
    }),
    attendance_14d_percent: pct(att.present, att.total),
    avg_quiz_percent: quizAvgs.length
      ? Math.round(quizAvgs.reduce((n, v) => n + v, 0) / quizAvgs.length)
      : null,
    students: rows,
    subjects: subjects.rows.map((s) => ({
      id: Number(s.id),
      name: s.name,
      icon: s.icon,
      color: s.color,
      teacher: s.teacher_id
        ? { id: Number(s.teacher_id), name: s.teacher }
        : null,
      chapters: s.chapters,
      lessons: s.lessons,
      quizzes: s.quizzes,
      avg_quiz_percent: s.quiz,
      quiz_attempts: s.attempts,
    })),
    assignments: {
      published,
      overdue: totals.rows[0]?.overdue ?? 0,
      // Of the latest eight: hand-ins against what the class could have handed in.
      submission_percent: pct(
        handedIn,
        rows.length * assignments.rows.filter((a) => a.is_published).length,
      ),
      recent: assignments.rows.map((a) => ({
        id: Number(a.id),
        slug: a.slug,
        title: a.title,
        subject: a.subject,
        due_date: iso8601(a.due_date ? new Date(a.due_date) : null),
        is_published: a.is_published,
        max_marks: a.max_marks,
        submitted: a.submitted,
        graded: a.graded,
      })),
    },
  };
}

/** Per subject, for the subjects list: content, where it's taught, and how the school's students score. */
export async function subjectsOverview(
  db: Db,
  subjectIds: bigint[],
  students: SQL,
) {
  const out = new Map<
    bigint,
    {
      lessons_count: number;
      videos_count: number;
      quizzes_count: number;
      classes_count: number;
      teachers: string[];
      avg_quiz_percent: number | null;
      quiz_attempts: number;
    }
  >();
  if (!subjectIds.length) return out;
  const { rows } = await db.execute<{
    id: string;
    lessons: number;
    videos: number;
    quizzes: number;
    classes: number;
    teachers: string[] | null;
    quiz: number | null;
    attempts: number;
  }>(sql`
    select s.id::text,
      (select count(*)::int from lessons l join chapters ch on ch.id = l.chapter_id where ch.subject_id = s.id and l.is_published) as lessons,
      (select count(*)::int from lessons l join chapters ch on ch.id = l.chapter_id where ch.subject_id = s.id and l.is_published and l.type = 'video' and l.video_status is distinct from 'processing' and (l.video_hls_path is not null or l.content_url is not null)) as videos,
      (select count(*)::int from quizzes q where q.subject_id = s.id and q.is_published) as quizzes,
      (select count(distinct cs.class_id)::int from class_subject cs where cs.subject_id = s.id) as classes,
      (select json_agg(distinct t.name) from class_subject cs join users t on t.id = cs.teacher_id where cs.subject_id = s.id) as teachers,
      (select round(avg(${QUIZ_PCT}))::int from quiz_attempts qa join quizzes q on q.id = qa.quiz_id
         where q.subject_id = s.id and qa.status = 'submitted' and qa.student_id in (${students})) as quiz,
      (select count(*)::int from quiz_attempts qa join quizzes q on q.id = qa.quiz_id
         where q.subject_id = s.id and qa.status = 'submitted' and qa.student_id in (${students})) as attempts
    from subjects s where s.id in (${ids(subjectIds)})`);
  for (const r of rows)
    out.set(BigInt(r.id), {
      lessons_count: r.lessons,
      videos_count: r.videos,
      quizzes_count: r.quizzes,
      classes_count: r.classes,
      teachers: r.teachers ?? [],
      avg_quiz_percent: r.quiz,
      quiz_attempts: r.attempts,
    });
  return out;
}
