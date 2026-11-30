/**
 * not in legacy (2026-11-29): 90 days of sample school life for testing on a real
 * database (production included), kept apart from real data and removable in one go.
 *
 *   npm run db:sample -- --confirm            add it (refuses if sample data exists)
 *   npm run db:sample -- --remove --confirm   delete everything it added
 *   npm run db:sample                          show what is there, change nothing
 *
 * What it adds (all fictional; nothing else in the database is changed):
 *  - two institutions, codes `SAMPLE-…` and names starting "Sample", with branches,
 *    an admin, a branch manager, teachers, classes (A.Y. of today), students and parents,
 *    and their own subjects, chapters, lessons and tests (school-owned content);
 *  - 90 days of attendance (weekdays), lessons watched, test attempts with answers,
 *    assignments with hand-ins and grades, notifications (last 30 days), parent ↔ teacher
 *    chat and AI tutor sessions;
 *  - a few individual (B2C) students in Bodhira Direct with trial, Basic and Premium
 *    subscriptions and paid invoices (numbers `SMPL-INV-…`), and the larger school's
 *    monthly plan payments. These show in the super admin's revenue.
 *
 * Every account's email ends in `@sample.bodhira.test` and has no phone. The password
 * comes from SAMPLE_PASSWORD (12+ characters; never printed); nothing uses a known
 * password. The whole add or remove is one transaction: it applies fully or not at all.
 */
import { loadEnv } from '../config/env';

loadEnv();

import { randomUUID } from 'node:crypto';
import { and, eq, inArray, like, or } from 'drizzle-orm';
import { hashPassword } from '../auth/password';
import { phpJsonEncode } from '../common/http/laravel';
import { DIRECT_CODE } from '../common/direct-school';
import { createDb, type Db } from './db';
import * as s from './schema';
import {
  CHAPTERS,
  noteFor,
  SAMPLE_PDFS,
  SAMPLE_VIDEOS,
  SUBJECTS,
} from './seed';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

export const SAMPLE_CODE = 'SAMPLE-';
export const SAMPLE_DOMAIN = 'sample.bodhira.test';
export const SAMPLE_INVOICE = 'SMPL-INV-';
const USER_MORPH = 'App\\Models\\User';
const DAY = 86_400_000;
const DAYS = 90;

// ---------------------------------------------------------------- helpers

/** Deterministic random numbers (mulberry32), so every run builds the same data. */
export function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (min: number, max: number) =>
      min + Math.floor(next() * (max - min + 1)),
    chance: (p: number) => next() < p,
    pick: <T>(list: readonly T[]) => list[Math.floor(next() * list.length)],
  };
}

/** The academic year a date falls in (it starts in April), e.g. "2026-27". */
export function academicYearOf(d: Date) {
  const y = d.getUTCFullYear() - (d.getUTCMonth() < 3 ? 1 : 0);
  return `${y}-${String((y + 1) % 100).padStart(2, '0')}`;
}

/** Midnight UTC `n` days before `today`. */
const dayStart = (today: Date, n: number) =>
  new Date(
    Date.UTC(
      today.getUTCFullYear(),
      today.getUTCMonth(),
      today.getUTCDate() - n,
    ),
  );

/** Weekdays (Mon–Fri) in the last `days` days, oldest first, excluding today. */
export function schoolDays(today: Date, days: number) {
  const out: Date[] = [];
  for (let n = days; n >= 1; n--) {
    const d = dayStart(today, n);
    const w = d.getUTCDay();
    if (w !== 0 && w !== 6) out.push(d);
  }
  return out;
}

const clamp = (v: number, lo: number, hi: number) =>
  Math.max(lo, Math.min(hi, v));

/** Inserts in batches and returns the inserted rows' ids, in order. */
async function insertIds<T extends { id: unknown }>(
  tx: Tx,
  table: Parameters<Tx['insert']>[0] & { id: unknown },
  rows: Record<string, unknown>[],
): Promise<bigint[]> {
  const ids: bigint[] = [];
  for (let i = 0; i < rows.length; i += 500) {
    const got = (await tx
      .insert(table)
      .values(rows.slice(i, i + 500) as never)
      .returning({
        id: (table as unknown as { id: never }).id,
      })) as unknown as T[];
    ids.push(...got.map((r) => r.id as bigint));
  }
  return ids;
}

/** Inserts in batches, ignoring the inserted rows. */
async function insertAll(
  tx: Tx,
  table: Parameters<Tx['insert']>[0],
  rows: Record<string, unknown>[],
) {
  for (let i = 0; i < rows.length; i += 1000) {
    await tx.insert(table).values(rows.slice(i, i + 1000));
  }
}

const FIRST = [
  'Aarav',
  'Ananya',
  'Vihaan',
  'Diya',
  'Arjun',
  'Isha',
  'Reyansh',
  'Saanvi',
  'Kabir',
  'Myra',
  'Aditya',
  'Anika',
  'Rohan',
  'Kavya',
  'Ishaan',
  'Meera',
  'Dhruv',
  'Tara',
  'Vivaan',
  'Riya',
  'Karthik',
  'Sneha',
  'Rahul',
  'Pooja',
  'Siddharth',
  'Lakshmi',
  'Nikhil',
  'Priya',
  'Varun',
  'Neha',
];
const LAST = [
  'Sharma',
  'Reddy',
  'Nair',
  'Iyer',
  'Patel',
  'Rao',
  'Gupta',
  'Verma',
  'Das',
  'Menon',
  'Kulkarni',
  'Joshi',
  'Pillai',
  'Singh',
  'Bhat',
];
const TEACHER_FIRST = [
  'Lakshmi',
  'Suresh',
  'Kavitha',
  'Ramesh',
  'Anitha',
  'Prakash',
  'Deepa',
  'Venkat',
  'Shalini',
  'Mohan',
  'Radha',
  'Kiran',
  'Usha',
  'Arvind',
  'Geetha',
];

interface SchoolPlan {
  code: string;
  name: string;
  slug: string;
  city: string;
  state: string;
  plan: string;
  maxStudents: number;
  maxTeachers: number;
  maxBranches: number;
  branches: string[];
  grades: string[];
  sections: string[];
  perClass: number;
  teachers: number;
  /** Monthly plan price for the sample payments (₹), or null for none. */
  monthlyRupees: number | null;
}

const SCHOOLS: SchoolPlan[] = [
  {
    code: `${SAMPLE_CODE}VPS`,
    name: 'Sample Vidya Public School',
    slug: 'sample-vidya-public-school',
    city: 'Hyderabad',
    state: 'Telangana',
    plan: 'pro',
    maxStudents: 500,
    maxTeachers: 60,
    maxBranches: 3,
    branches: ['Main Campus', 'City Campus'],
    grades: ['6', '7', '8', '9', '10'],
    sections: ['A', 'B'],
    perClass: 12,
    teachers: 10,
    monthlyRupees: 24999,
  },
  {
    code: `${SAMPLE_CODE}GFH`,
    name: 'Sample Greenfield High School',
    slug: 'sample-greenfield-high-school',
    city: 'Pune',
    state: 'Maharashtra',
    plan: 'starter',
    maxStudents: 200,
    maxTeachers: 25,
    maxBranches: 1,
    branches: ['Main Campus'],
    grades: ['8', '9', '10'],
    sections: ['A'],
    perClass: 12,
    teachers: 5,
    monthlyRupees: null,
  },
];

// ---------------------------------------------------------------- what's there

/** The sample institutions and accounts in the database (empty arrays when there are none). */
export async function sampleIds(db: Db | Tx) {
  const schools = await db
    .select({ id: s.schools.id })
    .from(s.schools)
    .where(like(s.schools.code, `${SAMPLE_CODE}%`));
  const schoolIds = schools.map((r) => r.id);
  const users = await db
    .select({ id: s.users.id })
    .from(s.users)
    .where(
      or(
        like(s.users.email, `%@${SAMPLE_DOMAIN}`),
        schoolIds.length ? inArray(s.users.school_id, schoolIds) : undefined,
      ),
    );
  return { schoolIds, userIds: users.map((r) => r.id) };
}

// ---------------------------------------------------------------- remove

/** Deletes every sample row: the accounts and what hangs off them, then the institutions. */
export async function removeSample(tx: Tx) {
  const { schoolIds, userIds } = await sampleIds(tx);
  const counts: Record<string, number> = {};
  const del = async (name: string, q: Promise<unknown[]>) => {
    counts[name] = (await q).length;
  };
  const users = userIds.length ? userIds : [0n];
  const schools = schoolIds.length ? schoolIds : [0n];
  // Polymorphic rows (no foreign keys) first, then what the cascades don't cover.
  await del(
    'notifications',
    tx
      .delete(s.notifications)
      .where(
        and(
          eq(s.notifications.notifiable_type, USER_MORPH),
          inArray(s.notifications.notifiable_id, users),
        ),
      )
      .returning({ id: s.notifications.id }),
  );
  await del(
    'sessions',
    tx
      .delete(s.personal_access_tokens)
      .where(
        and(
          eq(s.personal_access_tokens.tokenable_type, USER_MORPH),
          inArray(s.personal_access_tokens.tokenable_id, users),
        ),
      )
      .returning({ id: s.personal_access_tokens.id }),
  );
  await del(
    'invoices',
    tx
      .delete(s.invoices)
      .where(
        or(
          inArray(s.invoices.user_id, users),
          inArray(s.invoices.school_id, schools),
          like(s.invoices.number, `${SAMPLE_INVOICE}%`),
        ),
      )
      .returning({ id: s.invoices.id }),
  );
  await del(
    'subscriptions',
    tx
      .delete(s.subscriptions)
      .where(
        and(
          eq(s.subscriptions.subscribable_type, USER_MORPH),
          inArray(s.subscriptions.subscribable_id, users),
        ),
      )
      .returning({ id: s.subscriptions.id }),
  );
  await del(
    'payments',
    tx
      .delete(s.payments)
      .where(inArray(s.payments.school_id, schools))
      .returning({ id: s.payments.id }),
  );
  await del(
    'audit_logs',
    tx
      .delete(s.audit_logs)
      .where(inArray(s.audit_logs.user_id, users))
      .returning({ id: s.audit_logs.id }),
  );
  await del(
    'conversations',
    tx
      .delete(s.conversations)
      .where(
        or(
          inArray(s.conversations.user_one_id, users),
          inArray(s.conversations.user_two_id, users),
        ),
      )
      .returning({ id: s.conversations.id }),
  );
  await del(
    'ai_sessions',
    tx
      .delete(s.ai_chat_sessions)
      .where(inArray(s.ai_chat_sessions.user_id, users))
      .returning({ id: s.ai_chat_sessions.id }),
  );
  // School-owned content and classes go with the schools (cascades); accounts after their rows.
  await del(
    'assignments',
    tx
      .delete(s.assignments)
      .where(
        or(
          inArray(s.assignments.teacher_id, users),
          inArray(
            s.assignments.class_id,
            tx
              .select({ id: s.classes.id })
              .from(s.classes)
              .where(inArray(s.classes.school_id, schools)),
          ),
        ),
      )
      .returning({ id: s.assignments.id }),
  );
  await del(
    'quizzes',
    tx
      .delete(s.quizzes)
      .where(inArray(s.quizzes.school_id, schools))
      .returning({ id: s.quizzes.id }),
  );
  await del(
    'users',
    tx
      .delete(s.users)
      .where(inArray(s.users.id, users))
      .returning({ id: s.users.id }),
  );
  await del(
    'schools',
    tx
      .delete(s.schools)
      .where(inArray(s.schools.id, schools))
      .returning({ id: s.schools.id }),
  );
  return counts;
}

// ---------------------------------------------------------------- add

export async function addSample(
  tx: Tx,
  passwordHash: string,
  today = new Date(),
) {
  const r = rng(20261129);
  const start = dayStart(today, DAYS + 5);
  const stamp = (d: Date) => ({ created_at: d, updated_at: d });
  const days = schoolDays(today, DAYS);
  const year = academicYearOf(today);
  const counts: Record<string, number> = {};
  const add = (k: string, n: number) => (counts[k] = (counts[k] ?? 0) + n);
  const email = (local: string) => `${local}@${SAMPLE_DOMAIN}`;
  const at = (dayIndex: Date, hour: number, minute = 0) =>
    new Date(dayIndex.getTime() + (hour - 5.5) * 3_600_000 + minute * 60_000); // IST
  const lastLogin = () => {
    const p = r.next();
    if (p < 0.05) return null;
    const ago = p < 0.85 ? r.int(0, 6) : r.int(8, 40);
    return new Date(today.getTime() - ago * DAY - r.int(0, 600) * 60_000);
  };
  const notices: Record<string, unknown>[] = [];
  const chatted = new Set<string>();
  const notify = (
    userId: bigint,
    kind: string,
    data: Record<string, unknown>,
    when: Date,
  ) => {
    if (today.getTime() - when.getTime() > 30 * DAY || when > today) return;
    const read =
      today.getTime() - when.getTime() > 3 * DAY
        ? r.chance(0.75)
        : r.chance(0.2);
    notices.push({
      id: randomUUID(),
      type: `App\\Notifications\\${kind}`,
      notifiable_type: USER_MORPH,
      notifiable_id: userId,
      data: phpJsonEncode(data),
      read_at: read ? new Date(when.getTime() + r.int(10, 600) * 60_000) : null,
      ...stamp(when),
    });
  };

  for (const [si, plan] of SCHOOLS.entries()) {
    const tag = plan.code.slice(SAMPLE_CODE.length).toLowerCase();
    const [school] = await insertIds(tx, s.schools, [
      {
        name: plan.name,
        slug: plan.slug,
        code: plan.code,
        email: email(`office.${tag}`),
        address: `${10 + si} Sample Road`,
        city: plan.city,
        state: plan.state,
        country: 'India',
        plan: plan.plan,
        max_students: plan.maxStudents,
        max_teachers: plan.maxTeachers,
        max_branches: plan.maxBranches,
        plan_expires_at: new Date(today.getTime() + 60 * DAY),
        status: 'active',
        ...stamp(start),
      },
    ]);
    add('schools', 1);
    const branchIds = await insertIds(
      tx,
      s.branches,
      plan.branches.map((name, i) => ({
        school_id: school,
        name,
        code: `${tag.toUpperCase()}${i + 1}`,
        city: plan.city,
        state: plan.state,
        status: 'active',
        ...stamp(start),
      })),
    );
    add('branches', branchIds.length);

    // Staff: an admin, and a branch manager when there are branches.
    const staff = [
      {
        name: `${plan.name.replace('Sample ', '')} Admin`,
        email: email(`admin.${tag}`),
        role: 'admin',
        branch_id: null,
      },
      ...(branchIds.length > 1
        ? [
            {
              name: `City Campus Manager (${tag.toUpperCase()})`,
              email: email(`manager.${tag}`),
              role: 'branch_manager',
              branch_id: branchIds[1],
            },
          ]
        : []),
    ];
    await insertIds(
      tx,
      s.users,
      staff.map((u) => ({
        ...u,
        school_id: school,
        password: passwordHash,
        status: 'active',
        email_verified_at: start,
        last_login_at: lastLogin(),
        ...stamp(start),
      })),
    );
    add('users', staff.length);

    // Teachers: each has a subject they mostly teach.
    const teacherRows = Array.from({ length: plan.teachers }, (_, i) => ({
      name: `${TEACHER_FIRST[(i + si * 7) % TEACHER_FIRST.length]} ${LAST[(i * 3 + si) % LAST.length]}`,
      email: email(`teacher${i + 1}.${tag}`),
      role: 'teacher',
      school_id: school,
      branch_id: branchIds[i % branchIds.length],
      password: passwordHash,
      status: 'active',
      email_verified_at: start,
      last_login_at: lastLogin(),
      ...stamp(start),
    }));
    const teacherIds = await insertIds(tx, s.users, teacherRows);
    add('users', teacherIds.length);
    const teacherFor = (subjectIndex: number, classIndex: number) =>
      teacherIds[(subjectIndex + classIndex * 2) % teacherIds.length];

    // School-owned content per grade: 5 subjects × 2 chapters × 4 lessons, a 5-question test per chapter.
    const grade: Record<
      string,
      {
        subjectIds: bigint[];
        lessons: { id: bigint; dur: number }[];
        quizzes: { id: bigint; questions: bigint[]; subjectIndex: number }[];
      }
    > = {};
    for (const g of plan.grades) {
      const subjectIds = await insertIds(
        tx,
        s.subjects,
        SUBJECTS.map((subj, i) => ({
          school_id: school,
          name: subj.name,
          slug: `${tag}-${g}-${subj.name.toLowerCase().replace(/\W+/g, '-')}`,
          grade: g,
          icon: subj.icon,
          color: subj.color,
          description: `Grade ${g} ${subj.name} (sample).`,
          sort_order: i + 1,
          is_active: true,
          ...stamp(start),
        })),
      );
      add('subjects', subjectIds.length);
      const lessons: { id: bigint; dur: number }[] = [];
      const quizzes: {
        id: bigint;
        questions: bigint[];
        subjectIndex: number;
      }[] = [];
      for (const [i, subj] of SUBJECTS.entries()) {
        for (const [c, [title, description, videos, pdf]] of CHAPTERS[subj.name]
          .slice(0, 2)
          .entries()) {
          const [chapter] = await insertIds(tx, s.chapters, [
            {
              subject_id: subjectIds[i],
              title: `Chapter ${c + 1}: ${title}`,
              slug: `${tag}-${g}-${i}-ch-${c + 1}`,
              description,
              sort_order: c + 1,
              is_published: true,
              ...stamp(start),
            },
          ]);
          const defs: [string, number | null][] = [...videos, [pdf, null]];
          const ids = await insertIds(
            tx,
            s.lessons,
            defs.map(([lessonTitle, dur], l) => ({
              chapter_id: chapter,
              title: `${c + 1}.${l + 1} ${lessonTitle}`,
              slug: `${tag}-${g}-${i}-${c + 1}-${l + 1}`,
              type: dur === null ? 'pdf' : 'video',
              content_url:
                dur === null
                  ? SAMPLE_PDFS[l % SAMPLE_PDFS.length]
                  : SAMPLE_VIDEOS[(i + c + l) % SAMPLE_VIDEOS.length],
              content_body: noteFor(subj.name, title, lessonTitle),
              duration_sec: dur ?? 0,
              sort_order: l + 1,
              is_free: l === 0,
              is_published: true,
              ...stamp(start),
            })),
          );
          ids.forEach((id, l) => lessons.push({ id, dur: defs[l][1] ?? 0 }));
          const [quiz] = await insertIds(tx, s.quizzes, [
            {
              school_id: school,
              subject_id: subjectIds[i],
              chapter_id: chapter,
              created_by: teacherFor(i, 0),
              title: `Test - Chapter ${c + 1}: ${title}`,
              description: 'Chapter test (sample).',
              duration_min: 10,
              total_marks: 10,
              pass_marks: 4,
              is_published: true,
              ...stamp(start),
            },
          ]);
          const qids = await insertIds(
            tx,
            s.questions,
            [1, 2, 3, 4, 5].map((q) => ({
              quiz_id: quiz,
              body: `Question ${q} on ${title}?`,
              type: 'mcq',
              marks: 2,
              options: phpJsonEncode(
                ['A', 'B', 'C', 'D'].map((key) => ({
                  key,
                  text: `Option ${key}`,
                })),
              ),
              correct_answer: phpJsonEncode(['B']),
              sort_order: q,
              ...stamp(start),
            })),
          );
          quizzes.push({ id: quiz, questions: qids, subjectIndex: i });
        }
      }
      add('lessons', lessons.length);
      add('tests', quizzes.length);
      grade[g] = { subjectIds, lessons, quizzes };
    }

    // Classes, students and parents.
    let studentNo = 0;
    let classNo = 0;
    for (const g of plan.grades) {
      for (const section of plan.sections) {
        const ci = classNo++;
        const branch = branchIds[ci % branchIds.length];
        const classTeacher = teacherIds[ci % teacherIds.length];
        const [classId] = await insertIds(tx, s.classes, [
          {
            school_id: school,
            branch_id: branch,
            grade: g,
            section,
            class_teacher_id: classTeacher,
            academic_year: year,
            ...stamp(start),
          },
        ]);
        add('classes', 1);
        const subj = grade[g];
        await insertAll(
          tx,
          s.class_subject,
          subj.subjectIds.map((sid, i) => ({
            class_id: classId,
            subject_id: sid,
            teacher_id: teacherFor(i, ci),
            ...stamp(start),
          })),
        );

        // Students: each with a "diligence" that drives attendance, scores and hand-ins.
        const kids = Array.from({ length: plan.perClass }, () => {
          studentNo++;
          return {
            no: studentNo,
            diligence: clamp(0.35 + r.next() * 0.65, 0.35, 0.98),
            first: r.pick(FIRST),
            last: r.pick(LAST),
          };
        });
        const studentIds = await insertIds(
          tx,
          s.users,
          kids.map((k) => ({
            name: `${k.first} ${k.last}`,
            email: email(`student${k.no}.${tag}`),
            username: `smpl-${tag}-s${k.no}`,
            role: 'student',
            school_id: school,
            branch_id: branch,
            grade: g,
            gender: r.pick(['male', 'female']),
            password: passwordHash,
            status: r.chance(0.97) ? 'active' : 'inactive',
            email_verified_at: start,
            last_login_at: lastLogin(),
            ...stamp(start),
          })),
        );
        add('users', studentIds.length);
        await insertAll(
          tx,
          s.class_student,
          studentIds.map((id, i) => ({
            class_id: classId,
            student_id: id,
            roll_no: `${g}${section}${String(i + 1).padStart(2, '0')}`,
            ...stamp(start),
          })),
        );

        // Parents: one per student; every seventh student is a sibling sharing the previous parent.
        let parentId: bigint | null = null;
        for (const [i, k] of kids.entries()) {
          if (!(i > 0 && k.no % 7 === 0 && parentId)) {
            const mother = r.chance(0.5);
            [parentId] = await insertIds(tx, s.users, [
              {
                name: `${mother ? r.pick(['Sunita', 'Lakshmi', 'Kavita', 'Rekha', 'Anjali']) : r.pick(['Ravi', 'Sanjay', 'Mahesh', 'Anil', 'Vijay'])} ${k.last}`,
                email: email(`parent${k.no}.${tag}`),
                role: 'parent',
                school_id: school,
                password: passwordHash,
                status: 'active',
                email_verified_at: start,
                last_login_at: lastLogin(),
                ...stamp(start),
              },
            ]);
            add('users', 1);
          }
          await insertAll(tx, s.parent_student, [
            {
              parent_id: parentId,
              student_id: studentIds[i],
              relation: r.pick(['Father', 'Mother', 'Guardian']),
              ...stamp(start),
            },
          ]);
        }

        // Attendance on every school day (today stays unmarked so "take attendance" shows).
        const att: Record<string, unknown>[] = [];
        for (const d of days) {
          for (const [i, id] of studentIds.entries()) {
            const p = r.next();
            const d0 = kids[i].diligence;
            const status =
              p < 0.55 + d0 * 0.42
                ? 'present'
                : p < 0.6 + d0 * 0.42
                  ? 'late'
                  : p < 0.97
                    ? 'absent'
                    : 'excused';
            att.push({
              class_id: classId,
              student_id: id,
              date: d,
              status,
              marked_by: classTeacher,
              ...stamp(at(d, 9, 30)),
            });
          }
        }
        await insertAll(tx, s.attendance, att);
        add('attendance', att.length);

        // Lessons watched, spread over the 90 days.
        const progress: Record<string, unknown>[] = [];
        for (const [i, id] of studentIds.entries()) {
          for (const l of subj.lessons) {
            if (!r.chance(kids[i].diligence * 0.8)) continue;
            const done = r.chance(kids[i].diligence);
            const seen =
              days[
                Math.min(
                  days.length - 1,
                  Math.floor(Math.sqrt(r.next()) * days.length),
                )
              ];
            const when = at(seen, r.int(16, 21), r.int(0, 59));
            const pct = done ? 100 : r.int(10, 85);
            progress.push({
              student_id: id,
              lesson_id: l.id,
              status: done ? 'completed' : 'in_progress',
              watched_seconds: Math.round((l.dur * pct) / 100),
              progress_percent: pct,
              last_viewed_at: when,
              completed_at: done ? when : null,
              view_count: r.int(1, 4),
              ...stamp(when),
            });
          }
        }
        await insertAll(tx, s.lesson_progress, progress);
        add('lesson_progress', progress.length);

        // Test attempts with answers.
        for (const [i, id] of studentIds.entries()) {
          const d0 = kids[i].diligence;
          for (const q of subj.quizzes) {
            if (!r.chance(0.3 + d0 * 0.5)) continue;
            const correct = clamp(
              Math.round(5 * clamp(d0 + (r.next() - 0.5) * 0.4, 0, 1)),
              0,
              5,
            );
            const day = r.pick(days);
            const submitted = at(day, r.int(17, 21), r.int(0, 59));
            const [attempt] = await insertIds(tx, s.quiz_attempts, [
              {
                quiz_id: q.id,
                student_id: id,
                status: 'submitted',
                score: correct * 2,
                total_marks: 10,
                started_at: new Date(
                  submitted.getTime() - r.int(4, 10) * 60_000,
                ),
                submitted_at: submitted,
                ...stamp(submitted),
              },
            ]);
            await insertAll(
              tx,
              s.quiz_answers,
              q.questions.map((qid, n) => ({
                attempt_id: attempt,
                question_id: qid,
                answer: phpJsonEncode([
                  n < correct ? 'B' : r.pick(['A', 'C', 'D']),
                ]),
                is_correct: n < correct,
                marks_awarded: n < correct ? 2 : 0,
                ...stamp(submitted),
              })),
            );
            add('test_attempts', 1);
          }
        }

        // Assignments: one every three weeks per subject (the last one still open), with hand-ins and grades.
        for (const [sIdx, sid] of subj.subjectIds.entries()) {
          const teacher = teacherFor(sIdx, ci);
          for (const due of [-80, -59, -38, -17, -2, 5]) {
            const dueAt = new Date(
              dayStart(today, -due).getTime() + 18 * 3_600_000,
            );
            const created = new Date(dueAt.getTime() - 7 * DAY);
            const max = r.pick([20, 25, 50]);
            const [aid] = await insertIds(tx, s.assignments, [
              {
                class_id: classId,
                subject_id: sid,
                teacher_id: teacher,
                title: `${SUBJECTS[sIdx].name} worksheet ${Math.round((due + 101) / 21)}`,
                description:
                  'Complete the worksheet and upload your work (sample).',
                due_date: dueAt,
                max_marks: max,
                is_published: true,
                ...stamp(created),
              },
            ]);
            add('assignments', 1);
            for (const id of studentIds)
              notify(
                id,
                'AssignmentPublished',
                {
                  type: 'assignment.published',
                  icon: '📝',
                  title: 'New assignment',
                  body: `${SUBJECTS[sIdx].name} worksheet`,
                  meta: {
                    assignment_id: Number(aid),
                    class_id: Number(classId),
                    max_marks: max,
                  },
                },
                created,
              );
            const subs: Record<string, unknown>[] = [];
            for (const [i, id] of studentIds.entries()) {
              const d0 = kids[i].diligence;
              const open = due > 0;
              if (!r.chance(open ? 0.3 * d0 : d0)) continue;
              const late = !open && r.chance(0.1);
              const handedIn = new Date(
                dueAt.getTime() +
                  (late ? r.int(2, 30) : -r.int(1, 72)) * 3_600_000,
              );
              if (handedIn > today) continue;
              const graded = !open && due < -3 && r.chance(0.9);
              const gradedAt = graded
                ? new Date(handedIn.getTime() + r.int(1, 4) * DAY)
                : null;
              const score = graded
                ? clamp(
                    Math.round(
                      max * clamp(d0 + (r.next() - 0.5) * 0.3, 0.2, 1),
                    ),
                    0,
                    max,
                  )
                : null;
              subs.push({
                assignment_id: aid,
                student_id: id,
                note: r.chance(0.4) ? 'Done. Please check question 3.' : null,
                status: graded ? 'graded' : 'submitted',
                score,
                feedback: graded
                  ? r.pick([
                      'Good work.',
                      'Well done!',
                      'Revise the last section.',
                      'Neat and complete.',
                    ])
                  : null,
                graded_by: graded ? teacher : null,
                submitted_at: handedIn,
                graded_at: gradedAt,
                ...stamp(handedIn),
              });
              if (graded && gradedAt)
                notify(
                  id,
                  'SubmissionGraded',
                  {
                    type: 'submission.graded',
                    icon: '✅',
                    title: 'Assignment graded',
                    body: `${SUBJECTS[sIdx].name} worksheet — ${score}/${max}`,
                    meta: { assignment_id: Number(aid), score, max_marks: max },
                  },
                  gradedAt,
                );
            }
            await insertAll(tx, s.assignment_submissions, subs);
            add('submissions', subs.length);
          }
        }

        // A few parents chat with the class teacher.
        const chats = r.int(2, 4);
        for (let c = 0; c < chats; c++) {
          const sIdx = r.int(0, studentIds.length - 1);
          const parent = (
            await tx
              .select({ id: s.parent_student.parent_id })
              .from(s.parent_student)
              .where(eq(s.parent_student.student_id, studentIds[sIdx]))
          )[0]?.id;
          if (!parent) continue;
          const startDay = r.pick(days.slice(-60));
          const n = r.int(2, 6);
          const lines = [
            'Good morning, how is my child doing in class?',
            'Doing well overall; please make sure homework is handed in on time.',
            'Thank you, we will follow up at home.',
            'Can you share what to revise for the next test?',
            'Chapters 1 and 2: the worksheets cover them.',
            'Noted, thank you.',
          ];
          const msgs = Array.from({ length: n }, (_, m) => ({
            sender: m % 2 === 0 ? parent : classTeacher,
            body: lines[m % lines.length],
            when: new Date(
              at(startDay, 10).getTime() + m * r.int(30, 600) * 60_000,
            ),
          }));
          const last = msgs[msgs.length - 1].when;
          // One conversation per pair, lower id first (as the chat API stores and finds it).
          const pair = `${parent}-${classTeacher}`;
          if (chatted.has(pair)) continue;
          chatted.add(pair);
          const [one, two] =
            parent < classTeacher
              ? [parent, classTeacher]
              : [classTeacher, parent];
          const [conv] = await insertIds(tx, s.conversations, [
            {
              user_one_id: one,
              user_two_id: two,
              last_message_at: last,
              ...stamp(msgs[0].when),
            },
          ]);
          await insertAll(
            tx,
            s.messages,
            msgs.map((m, idx) => ({
              conversation_id: conv,
              sender_id: m.sender,
              body: m.body,
              read_at:
                idx < msgs.length - 1 || r.chance(0.5)
                  ? new Date(m.when.getTime() + 600_000)
                  : null,
              ...stamp(m.when),
            })),
          );
          add('chat_messages', msgs.length);
        }

        // AI tutor sessions for some students.
        for (const [i, id] of studentIds.entries()) {
          if (!r.chance(0.35 + kids[i].diligence * 0.2)) continue;
          for (let n = r.int(1, 3); n > 0; n--) {
            const sIdx = r.int(0, SUBJECTS.length - 1);
            const when = at(r.pick(days), r.int(17, 22), r.int(0, 59));
            const turns = r.int(1, 3);
            const [sess] = await insertIds(tx, s.ai_chat_sessions, [
              {
                user_id: id,
                title: `${SUBJECTS[sIdx].name} doubt`,
                mode: 'chat',
                last_message_at: new Date(when.getTime() + turns * 120_000),
                ...stamp(when),
              },
            ]);
            await insertAll(
              tx,
              s.ai_chat_messages,
              Array.from({ length: turns * 2 }, (_, m) => ({
                session_id: sess,
                role: m % 2 === 0 ? 'user' : 'assistant',
                content:
                  m % 2 === 0
                    ? `Can you explain this ${SUBJECTS[sIdx].name} question step by step?`
                    : 'Sure. Start from the definition, then work through one example (sample answer).',
                tokens: m % 2 === 0 ? r.int(20, 60) : r.int(150, 400),
                ...stamp(new Date(when.getTime() + m * 60_000)),
              })),
            );
            add('ai_sessions', 1);
          }
        }
      }
    }

    // The larger school's monthly plan payments (super admin revenue).
    if (plan.monthlyRupees) {
      const pays = [2, 1, 0].map((m) => {
        const from = dayStart(today, 30 * m + 25);
        return {
          school_id: school,
          gateway: 'demo',
          gateway_payment_id: `sample_pay_${tag}_${m}`,
          plan: plan.plan,
          amount_paise: BigInt(plan.monthlyRupees! * 100),
          currency: 'INR',
          status: 'paid',
          period_start: from,
          period_end: new Date(from.getTime() + 30 * DAY),
          meta: phpJsonEncode({ sample: true }),
          ...stamp(from),
        };
      });
      await insertAll(tx, s.payments, pays);
      add('payments', pays.length);
    }
  }

  // Individual (B2C) students in Bodhira Direct: trials, Basic and Premium with paid invoices.
  const direct =
    (
      await tx
        .select({ id: s.schools.id })
        .from(s.schools)
        .where(eq(s.schools.code, DIRECT_CODE))
    )[0]?.id ?? null;
  const plans = await tx
    .select()
    .from(s.plans)
    .where(inArray(s.plans.key, ['individual_basic', 'individual_premium']));
  const planBy = new Map(plans.map((p) => [p.key, p]));
  const times = (n: number, v: string) => Array.from({ length: n }, () => v);
  const kinds = [
    ...times(4, 'trial'),
    ...times(5, 'individual_basic'),
    ...times(3, 'individual_premium'),
  ];
  let inv = 0;
  for (const [i, kind] of kinds.entries()) {
    const joined = dayStart(
      today,
      kind === 'trial' ? r.int(1, 6) : r.int(20, 88),
    );
    const [uid] = await insertIds(tx, s.users, [
      {
        name: `${r.pick(FIRST)} ${r.pick(LAST)}`,
        email: email(`individual${i + 1}`),
        username: `smpl-ind-${i + 1}`,
        role: 'student',
        school_id: direct,
        grade: r.pick(['9', '10']),
        password: passwordHash,
        status: 'active',
        email_verified_at: joined,
        last_login_at: lastLogin(),
        ...stamp(joined),
      },
    ]);
    add('users', 1);
    const p = planBy.get(kind);
    const months =
      kind === 'trial'
        ? 0
        : Math.max(
            1,
            Math.ceil((today.getTime() - joined.getTime()) / (30 * DAY)),
          );
    const periodStart =
      kind === 'trial'
        ? joined
        : dayStart(
            today,
            (today.getTime() - joined.getTime()) / DAY - (months - 1) * 30,
          );
    const [sub] = await insertIds(tx, s.subscriptions, [
      {
        subscribable_type: USER_MORPH,
        subscribable_id: uid,
        plan: kind === 'trial' ? 'trial' : kind,
        status: kind === 'trial' ? 'trialing' : 'active',
        trial_ends_at:
          kind === 'trial' ? new Date(joined.getTime() + 7 * DAY) : null,
        current_period_start: periodStart,
        current_period_end: new Date(
          periodStart.getTime() + (kind === 'trial' ? 7 : 30) * DAY,
        ),
        meta: phpJsonEncode({
          cycle: 'monthly',
          sample: true,
          gateway: 'demo',
        }),
        ...stamp(joined),
      },
    ]);
    add('subscriptions', 1);
    if (!p || kind === 'trial') continue;
    const base = Number(p.monthly_price) * 100;
    const tax = Math.round((base * 1800) / 10000);
    const rows = Array.from({ length: months }, (_, m) => {
      const issued = new Date(joined.getTime() + m * 30 * DAY + 3_600_000);
      return {
        number: `${SAMPLE_INVOICE}${String(++inv).padStart(5, '0')}`,
        user_id: uid,
        school_id: direct,
        subscription_id: sub,
        plan_key: p.key,
        plan_name: p.name,
        cycle: 'monthly',
        amount_paise: BigInt(base),
        tax_rate_bps: 1800,
        tax_paise: BigInt(tax),
        total_paise: BigInt(base + tax),
        currency: 'INR',
        status: 'paid',
        issued_at: issued,
        paid_at: issued,
        billing_name: 'Sample student',
        billing_email: email(`individual${i + 1}`),
        meta: phpJsonEncode({ sample: true }),
        ...stamp(issued),
      };
    });
    await insertAll(tx, s.invoices, rows);
    add('invoices', rows.length);
  }

  await insertAll(tx, s.notifications, notices);
  add('notifications', notices.length);
  return counts;
}

// ---------------------------------------------------------------- command line

/** host:port/db of the target, without the password (for the operator to check). */
export function target(url: string | undefined) {
  try {
    const u = new URL(url ?? '');
    return `${u.hostname}:${u.port || 5432}${u.pathname}`;
  } catch {
    return 'an invalid DATABASE_URL';
  }
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const db = createDb();
  try {
    console.log(`Database: ${target(process.env.DATABASE_URL)}`);
    const before = await sampleIds(db);
    console.log(
      `Sample data now: ${before.schoolIds.length} institution(s), ${before.userIds.length} account(s).`,
    );
    if (!args.has('--confirm')) {
      console.log(
        'Nothing changed. Add --confirm to add the sample data, or --remove --confirm to delete it.',
      );
      return;
    }
    if (args.has('--remove')) {
      const counts = await db.transaction((tx) => removeSample(tx));
      console.log('Removed:', counts);
      return;
    }
    if (before.schoolIds.length || before.userIds.length)
      throw new Error(
        'Sample data is already there. Remove it first (--remove --confirm).',
      );
    const password = process.env.SAMPLE_PASSWORD ?? '';
    if (password.length < 12)
      throw new Error(
        'Set SAMPLE_PASSWORD (12+ characters) for the sample accounts.',
      );
    const hash = await hashPassword(password);
    const started = Date.now();
    const counts = await db.transaction((tx) => addSample(tx, hash));
    console.log(
      `Added in ${Math.round((Date.now() - started) / 1000)} s:`,
      counts,
    );
    console.log(
      `Accounts: admin.vps@${SAMPLE_DOMAIN}, manager.vps@…, teacher1.vps@…, student1.vps@…, parent1.vps@…, admin.gfh@…, individual1@… (password: SAMPLE_PASSWORD).`,
    );
  } finally {
    await db.$client.end();
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
