import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from '../db/db';
import { outer } from '../db/helpers';

import {
  class_student,
  class_subject,
  classes,
  lesson_progress,
  parent_student,
  quiz_attempts,
  users,
} from '../db/schema';
import { classLabel } from '../teacher/teacher.service';

type Row = { id: bigint; role: string };
type ClassRef = {
  id: bigint;
  slug: string | null;
  label: string;
  academic_year: string | null;
};
export type UserRowDetails = {
  classes?: ClassRef[];
  parents_count?: number;
  lessons_completed?: number;
  quiz_attempts?: number;
  avg_quiz_percent?: number | null;
  classes_count?: number;
  subjects_count?: number;
  children?: { id: bigint; name: string }[];
};

/**
 * not in legacy (2026-11-29): what the users list shows beside each account, for one page
 * of rows in a few grouped queries. Students: classes, linked parents, lessons and quiz
 * average. Teachers: classes and subjects taught. Parents: their children.
 */
export async function userRowDetails(db: Db, rows: Row[]) {
  const out = new Map<bigint, UserRowDetails>();
  const of = (role: string) =>
    rows.filter((r) => r.role === role).map((r) => r.id);
  const [students, teachers, parents] = [
    of('student'),
    of('teacher'),
    of('parent'),
  ];
  const get = (id: bigint) => out.get(id) ?? out.set(id, {}).get(id)!;

  if (students.length) {
    const [cls, par, les, quiz] = await Promise.all([
      db
        .select({
          sid: class_student.student_id,
          id: classes.id,
          slug: classes.slug,
          grade: classes.grade,
          section: classes.section,
          academic_year: classes.academic_year,
        })
        .from(class_student)
        .innerJoin(classes, eq(classes.id, class_student.class_id))
        .where(inArray(class_student.student_id, students))
        .orderBy(classes.grade, classes.section),
      db
        .select({
          sid: parent_student.student_id,
          n: sql<number>`count(*)::int`,
        })
        .from(parent_student)
        .where(inArray(parent_student.student_id, students))
        .groupBy(parent_student.student_id),
      db
        .select({
          sid: lesson_progress.student_id,
          n: sql<number>`count(*)::int`,
        })
        .from(lesson_progress)
        .where(
          and(
            inArray(lesson_progress.student_id, students),
            eq(lesson_progress.status, 'completed'),
          ),
        )
        .groupBy(lesson_progress.student_id),
      db
        .select({
          sid: quiz_attempts.student_id,
          n: sql<number>`count(*)::int`,
          avg: sql<number>`round(avg(case when ${quiz_attempts.total_marks} > 0 then (${quiz_attempts.score}::float8 / ${quiz_attempts.total_marks}) * 100 else 0 end))::int`,
        })
        .from(quiz_attempts)
        .where(
          and(
            inArray(quiz_attempts.student_id, students),
            eq(quiz_attempts.status, 'submitted'),
          ),
        )
        .groupBy(quiz_attempts.student_id),
    ]);
    for (const id of students)
      Object.assign(get(id), {
        classes: [],
        parents_count: 0,
        lessons_completed: 0,
        quiz_attempts: 0,
        avg_quiz_percent: null,
      });
    for (const c of cls)
      get(c.sid).classes!.push({
        id: c.id,
        slug: c.slug,
        label: classLabel(c),
        academic_year: c.academic_year,
      });
    for (const p of par) get(p.sid).parents_count = p.n;
    for (const l of les) get(l.sid).lessons_completed = l.n;
    for (const q of quiz)
      Object.assign(get(q.sid), {
        quiz_attempts: q.n,
        avg_quiz_percent: q.avg,
      });
  }

  if (teachers.length) {
    // Classes they teach a subject in, or are class teacher of.
    const taught = await db
      .select({
        tid: users.id,
        classes: sql<number>`(select count(distinct c.id)::int from ${classes} c where c.class_teacher_id = ${outer('users', 'id')} or exists (select 1 from ${class_subject} cs where cs.class_id = c.id and cs.teacher_id = ${outer('users', 'id')}))`,
        subjects: sql<number>`(select count(distinct cs.subject_id)::int from ${class_subject} cs where cs.teacher_id = ${outer('users', 'id')})`,
      })
      .from(users)
      .where(inArray(users.id, teachers));
    for (const t of taught)
      Object.assign(get(t.tid), {
        classes_count: t.classes,
        subjects_count: t.subjects,
      });
  }

  if (parents.length) {
    const kids = await db
      .select({ pid: parent_student.parent_id, id: users.id, name: users.name })
      .from(parent_student)
      .innerJoin(users, eq(users.id, parent_student.student_id))
      .where(inArray(parent_student.parent_id, parents))
      .orderBy(users.name);
    for (const id of parents) get(id).children = [];
    for (const k of kids) get(k.pid).children!.push({ id: k.id, name: k.name });
  }
  return out;
}
