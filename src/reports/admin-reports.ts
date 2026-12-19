import { sql, type SQL } from 'drizzle-orm';
import { Role } from '../common/roles';
import {
  adminClasses,
  adminUsers,
  isBranchManager,
} from '../admin/admin.service';
import {
  forbidden,
  inWindow,
  pct,
  query,
  type Ctx,
  type ReportDef,
  type Row,
} from './report-kit';

/**
 * not in legacy (2026-12-05): the institution admin's reports. Scoped exactly like the admin
 * APIs: the school's people and classes (`adminUsers`, `adminClasses`), and a branch manager's
 * branch only. Every query reads through the two subqueries `scope()` returns, so no report
 * can reach another school's or branch's rows.
 */
const label = (a: string) =>
  sql.raw(`'Grade ' || ${a}.grade || ' - ' || ${a}.section`);
const sum = (rows: Row[], k: string) =>
  rows.reduce((n, r) => n + Number(r[k] ?? 0), 0);

function scope(c: Ctx) {
  const a = c.actor;
  if (a.school_id === null) throw forbidden(); // a super admin or staff account has no school here
  const branch = isBranchManager(a)
    ? (a.branch_id ?? -1n)
    : c.f.branch
      ? BigInt(c.f.branch)
      : null;
  const classFilter: SQL = c.f.class
    ? sql`and id = ${c.f.class}::bigint`
    : sql``;
  const classes = sql`select id from classes where ${adminClasses(a)}
    ${branch !== null ? sql`and branch_id = ${branch}` : sql``}
    ${c.f.grade ? sql`and grade = ${c.f.grade}` : sql``} ${classFilter}`;
  const students = sql`select id from users where ${adminUsers(a)} and role = 'student'
    ${branch !== null ? sql`and branch_id = ${branch}` : sql``}
    ${c.f.class ? sql`and id in (select student_id from class_student where class_id = ${c.f.class}::bigint)` : sql``}`;
  return { classes, students, branch, schoolId: a.school_id };
}

const BRANCH: ReportDef['filters'][number] = {
  name: 'branch',
  label: 'Branch',
  type: 'branch',
};
const CLASSF: ReportDef['filters'][number] = {
  name: 'class',
  label: 'Class',
  type: 'class',
};
const GRADE: ReportDef['filters'][number] = {
  name: 'grade',
  label: 'Grade',
  type: 'text',
};
const SUBJECT: ReportDef['filters'][number] = {
  name: 'subject',
  label: 'Subject',
  type: 'subject',
};
const ADMINS = [Role.Admin, Role.BranchManager];
const pctExpr = sql`case when qa.total_marks > 0 then qa.score::float8 / qa.total_marks * 100 end`;

const attendance: ReportDef = {
  key: 'attendance',
  title: 'Attendance',
  description:
    'Percent present per class or student, with the students below the attendance threshold.',
  roles: ADMINS,
  dates: { days: 30 },
  filters: [
    {
      name: 'by',
      label: 'Group by',
      type: 'select',
      options: [
        ['class', 'Class'],
        ['student', 'Student'],
      ],
    },
    BRANCH,
    CLASSF,
    GRADE,
    {
      name: 'threshold',
      label: 'Low attendance below (%)',
      type: 'number',
      min: 1,
      max: 100,
    },
    {
      name: 'low',
      label: 'Show',
      type: 'select',
      options: [['1', 'Low attendance only']],
    },
  ],
  async run(c) {
    const s = scope(c);
    const threshold = Number(c.f.threshold ?? 75);
    // present counts late, as the dashboard does
    const agg = sql`count(*) as records, count(*) filter (where a.status in ('present', 'late')) as present,
      count(*) filter (where a.status = 'absent') as absent, count(*) filter (where a.status = 'late') as late,
      count(*) filter (where a.status = 'excused') as excused`;
    const where = sql`a.class_id in (${s.classes}) and a.student_id in (${s.students}) and ${inWindow('a.date', c)}`;
    const students: Row[] = (
      await query(
        c.db,
        sql`select u.name as student, ${label('c')} as class, ${agg}
          from attendance a join classes c on c.id = a.class_id join users u on u.id = a.student_id
          where ${where} group by u.id, u.name, c.id order by u.name, u.id, c.id`,
      )
    ).map((r): Row => ({
      ...r,
      pct: pct(Number(r.present), Number(r.records)),
    }));
    const low = students.filter((r) => Number(r.pct) < threshold);
    let rows: Row[];
    if ((c.f.by ?? 'class') === 'student') {
      rows = (c.f.low ? low : students).sort(
        (x, y) => Number(x.pct) - Number(y.pct),
      );
    } else {
      rows = (
        await query(
          c.db,
          sql`select ${label('c')} as class, coalesce(b.name, '—') as branch, count(distinct a.student_id) as students,
            count(distinct a.date) as days, ${agg}
            from attendance a join classes c on c.id = a.class_id left join branches b on b.id = c.branch_id
            where ${where} group by c.id, b.name order by c.grade, c.section, c.id`,
        )
      ).map((r) => ({ ...r, pct: pct(Number(r.present), Number(r.records)) }));
      if (c.f.low) rows = rows.filter((r) => Number(r.pct) < threshold);
    }
    const byStudent = (c.f.by ?? 'class') === 'student';
    return {
      summary: [
        {
          label: 'Percent present',
          value: pct(sum(students, 'present'), sum(students, 'records')),
          fmt: 'pct',
        },
        { label: 'Records', value: sum(students, 'records'), fmt: 'int' },
        {
          label: 'Students tracked',
          value: new Set(students.map((r) => r.student)).size,
          fmt: 'int',
        },
        { label: `Below ${threshold}%`, value: low.length, fmt: 'int' },
      ],
      columns: [
        ...(byStudent ? [{ key: 'student', label: 'Student' }] : []),
        { key: 'class', label: 'Class' },
        ...(byStudent
          ? []
          : [
              { key: 'branch', label: 'Branch' },
              { key: 'students', label: 'Students', fmt: 'int' as const },
              { key: 'days', label: 'Days marked', fmt: 'int' as const },
            ]),
        { key: 'records', label: 'Records', fmt: 'int' },
        { key: 'present', label: 'Present', fmt: 'int' },
        { key: 'absent', label: 'Absent', fmt: 'int' },
        { key: 'late', label: 'Late', fmt: 'int' },
        { key: 'excused', label: 'Excused', fmt: 'int' },
        { key: 'pct', label: '% present', fmt: 'pct' },
      ],
      rows,
      chart: {
        title: '% present',
        x: byStudent ? 'student' : 'class',
        y: 'pct',
        fmt: 'pct',
      },
    };
  },
};

const academics: ReportDef = {
  key: 'academics',
  title: 'Academic performance',
  description:
    'Test results per class, subject or student: attempts, average, pass rate, best and worst.',
  roles: ADMINS,
  dates: { days: 90 },
  filters: [
    {
      name: 'by',
      label: 'Group by',
      type: 'select',
      options: [
        ['class', 'Class'],
        ['subject', 'Subject'],
        ['student', 'Student'],
      ],
    },
    BRANCH,
    CLASSF,
    GRADE,
    SUBJECT,
  ],
  async run(c) {
    const s = scope(c);
    const by = c.f.by ?? 'class';
    const where = sql`qa.status = 'submitted' and ${inWindow('qa.submitted_at', c)} and qa.student_id in (${s.students})
      ${c.f.subject ? sql`and q.subject_id = ${c.f.subject}::bigint` : sql``}`;
    const agg = sql`count(*) as attempts, round(avg(${pctExpr})::numeric, 1) as avg_pct,
      round(100.0 * count(*) filter (where qa.score >= q.pass_marks) / count(*), 1) as pass_rate,
      round(max(${pctExpr})::numeric, 1) as highest, round(min(${pctExpr})::numeric, 1) as lowest`;
    const from = sql`from quiz_attempts qa join quizzes q on q.id = qa.quiz_id`;
    const studentRows = () =>
      query(
        c.db,
        sql`select u.name as name,
          (select string_agg(${label('k')}, ', ' order by k.id) from class_student cs join classes k on k.id = cs.class_id
            where cs.student_id = u.id and k.id in (${s.classes})) as class, ${agg}
          ${from} join users u on u.id = qa.student_id where ${where}
          group by u.id, u.name order by avg(${pctExpr}) desc nulls last, u.name, u.id`,
      );
    const students = await studentRows();
    let rows: Row[];
    if (by === 'student')
      rows = students.map((r, i) => ({ rank: i + 1, ...r }));
    else if (by === 'class')
      rows = await query(
        c.db,
        sql`select ${label('c')} as name, ${agg}
          ${from} join class_student cs on cs.student_id = qa.student_id join classes c on c.id = cs.class_id
          where ${where} and c.id in (${s.classes}) group by c.id order by c.grade, c.section, c.id`,
      );
    else
      rows = await query(
        c.db,
        sql`select coalesce(sj.name, 'No subject') as name, ${agg}
          ${from} left join subjects sj on sj.id = q.subject_id
          where ${where} group by sj.id, sj.name order by sj.name nulls last, sj.id`,
      );
    const attempts = sum(students, 'attempts');
    const person = (r?: Row) => (r ? `${r.name} (${r.avg_pct ?? 0}%)` : '—');
    return {
      summary: [
        { label: 'Tests attempted', value: attempts, fmt: 'int' },
        { label: 'Students', value: students.length, fmt: 'int' },
        {
          label: 'Average score',
          value: attempts
            ? Math.round(
                (students.reduce(
                  (n, r) => n + Number(r.avg_pct ?? 0) * Number(r.attempts),
                  0,
                ) /
                  attempts) *
                  10,
              ) / 10
            : 0,
          fmt: 'pct',
        },
        { label: 'Top student', value: person(students[0]) },
        {
          label: 'Lowest student',
          value: person(
            students.length > 1 ? students[students.length - 1] : undefined,
          ),
        },
      ],
      columns: [
        ...(by === 'student'
          ? [{ key: 'rank', label: 'Rank', fmt: 'int' as const }]
          : []),
        {
          key: 'name',
          label:
            by === 'student' ? 'Student' : by === 'class' ? 'Class' : 'Subject',
        },
        ...(by === 'student' ? [{ key: 'class', label: 'Class' }] : []),
        { key: 'attempts', label: 'Attempts', fmt: 'int' },
        { key: 'avg_pct', label: 'Average', fmt: 'pct' },
        { key: 'pass_rate', label: 'Pass rate', fmt: 'pct' },
        { key: 'highest', label: 'Highest', fmt: 'pct' },
        { key: 'lowest', label: 'Lowest', fmt: 'pct' },
      ],
      rows,
      chart: { title: 'Average score', x: 'name', y: 'avg_pct', fmt: 'pct' },
    };
  },
};

const assignments: ReportDef = {
  key: 'assignments',
  title: 'Assignments',
  description:
    'Submitted, pending, late and graded work per class or student, for assignments created in the period.',
  roles: ADMINS,
  dates: { days: 90, what: 'Assigned' },
  filters: [
    {
      name: 'by',
      label: 'Group by',
      type: 'select',
      options: [
        ['class', 'Class'],
        ['student', 'Student'],
      ],
    },
    BRANCH,
    CLASSF,
    GRADE,
    SUBJECT,
  ],
  async run(c) {
    const s = scope(c);
    const by = c.f.by ?? 'class';
    const aw = sql`a.is_published and ${inWindow('a.created_at', c)} ${c.f.subject ? sql`and a.subject_id = ${c.f.subject}::bigint` : sql``}`;
    const counts = sql`count(s.id) as submitted, count(s.id) filter (where s.submitted_at > a.due_date) as late,
      count(s.id) filter (where s.graded_at is not null) as graded`;
    const rows =
      by === 'student'
        ? await query(
            c.db,
            sql`select u.name as name, ${label('c')} as class, count(a.id) as assignments, ${counts},
              count(a.id) - count(s.id) as pending
              from class_student cs join classes c on c.id = cs.class_id
              join users u on u.id = cs.student_id
              join assignments a on a.class_id = c.id and ${aw}
              left join assignment_submissions s on s.assignment_id = a.id and s.student_id = u.id
              where c.id in (${s.classes}) and u.id in (${s.students})
              group by u.id, u.name, c.id order by u.name, u.id, c.id`,
          )
        : await query(
            c.db,
            sql`select ${label('c')} as name, count(distinct a.id) as assignments,
              count(distinct a.id) * (select count(*) from class_student cs where cs.class_id = c.id and cs.student_id in (${s.students})) as expected,
              ${counts}
              from classes c join assignments a on a.class_id = c.id and ${aw}
              left join assignment_submissions s on s.assignment_id = a.id and s.student_id in (${s.students})
              where c.id in (${s.classes}) group by c.id order by c.grade, c.section, c.id`,
          );
    const [total] = await query(
      c.db,
      sql`select count(*) as n from assignments a where a.class_id in (${s.classes}) and ${aw}`,
    );
    if (by === 'class')
      for (const r of rows)
        r.pending = Math.max(0, Number(r.expected) - Number(r.submitted));
    return {
      summary: [
        { label: 'Assignments', value: total.n, fmt: 'int' },
        { label: 'Submitted', value: sum(rows, 'submitted'), fmt: 'int' },
        { label: 'Pending', value: sum(rows, 'pending'), fmt: 'int' },
        { label: 'Late', value: sum(rows, 'late'), fmt: 'int' },
        { label: 'Graded', value: sum(rows, 'graded'), fmt: 'int' },
      ],
      columns: [
        { key: 'name', label: by === 'student' ? 'Student' : 'Class' },
        ...(by === 'student' ? [{ key: 'class', label: 'Class' }] : []),
        { key: 'assignments', label: 'Assignments', fmt: 'int' },
        { key: 'submitted', label: 'Submitted', fmt: 'int' },
        { key: 'pending', label: 'Pending', fmt: 'int' },
        { key: 'late', label: 'Late', fmt: 'int' },
        { key: 'graded', label: 'Graded', fmt: 'int' },
      ],
      rows,
      chart: { title: 'Submitted', x: 'name', y: 'submitted' },
    };
  },
};

const progress: ReportDef = {
  key: 'progress',
  title: 'Student progress',
  description:
    'Per student: lessons completed, watch time, tests attempted and last sign-in.',
  roles: ADMINS,
  dates: { days: 30 },
  filters: [BRANCH, CLASSF, GRADE],
  async run(c) {
    const s = scope(c);
    // minutes: watched_seconds is per lesson, so it is the watch time of lessons last viewed in the period
    const rows = await query(
      c.db,
      sql`select users.name as name,
        (select string_agg(${label('k')}, ', ' order by k.id) from class_student cs join classes k on k.id = cs.class_id
          where cs.student_id = users.id and k.id in (${s.classes})) as class,
        (select count(*) from lesson_progress lp where lp.student_id = users.id and lp.status = 'completed' and ${inWindow('lp.completed_at', c)}) as lessons,
        (select coalesce(round(sum(lp.watched_seconds) / 60.0, 0), 0) from lesson_progress lp where lp.student_id = users.id and ${inWindow('lp.last_viewed_at', c)}) as minutes,
        (select count(*) from quiz_attempts qa where qa.student_id = users.id and qa.status = 'submitted' and ${inWindow('qa.submitted_at', c)}) as tests,
        to_char(users.last_login_at + interval '5 hours 30 minutes', 'YYYY-MM-DD') as last_login
      from users where users.id in (${s.students})
        ${c.f.grade ? sql`and users.id in (select cs.student_id from class_student cs join classes k on k.id = cs.class_id where k.grade = ${c.f.grade})` : sql``}
      order by lessons desc, users.name, users.id`,
    );
    return {
      summary: [
        { label: 'Students', value: rows.length, fmt: 'int' },
        { label: 'Lessons completed', value: sum(rows, 'lessons'), fmt: 'int' },
        { label: 'Watch time', value: sum(rows, 'minutes'), fmt: 'minutes' },
        { label: 'Tests attempted', value: sum(rows, 'tests'), fmt: 'int' },
        {
          label: 'No lesson completed',
          value: rows.filter((r) => !Number(r.lessons)).length,
          fmt: 'int',
        },
      ],
      columns: [
        { key: 'name', label: 'Student' },
        { key: 'class', label: 'Class' },
        { key: 'lessons', label: 'Lessons completed', fmt: 'int' },
        { key: 'minutes', label: 'Watch time', fmt: 'minutes' },
        { key: 'tests', label: 'Tests attempted', fmt: 'int' },
        { key: 'last_login', label: 'Last sign-in', fmt: 'date' },
      ],
      rows,
    };
  },
};

const teachers: ReportDef = {
  key: 'teachers',
  title: 'Teacher activity',
  description:
    'Per teacher: assignments created, work graded, grading turnaround and attendance marked.',
  roles: ADMINS,
  dates: { days: 30 },
  filters: [BRANCH],
  async run(c) {
    const s = scope(c);
    const rows = await query(
      c.db,
      sql`select users.name as name, coalesce(b.name, '—') as branch,
        (select count(*) from assignments a where a.teacher_id = users.id and ${inWindow('a.created_at', c)}) as assignments,
        (select count(*) from assignment_submissions g where g.graded_by = users.id and ${inWindow('g.graded_at', c)}) as graded,
        (select round(avg(extract(epoch from g.graded_at - g.submitted_at) / 3600)::numeric, 1) from assignment_submissions g
          where g.graded_by = users.id and g.submitted_at is not null and ${inWindow('g.graded_at', c)}) as turnaround,
        (select count(distinct (t.class_id, t.date)) from attendance t where t.marked_by = users.id and ${inWindow('t.date', c)}) as attendance_days
      from users left join branches b on b.id = users.branch_id
      where ${adminUsers(c.actor)} and users.role = 'teacher' ${s.branch !== null ? sql`and users.branch_id = ${s.branch}` : sql``}
      order by users.name, users.id`,
    );
    return {
      summary: [
        { label: 'Teachers', value: rows.length, fmt: 'int' },
        {
          label: 'Assignments created',
          value: sum(rows, 'assignments'),
          fmt: 'int',
        },
        { label: 'Submissions graded', value: sum(rows, 'graded'), fmt: 'int' },
        {
          label: 'Inactive teachers',
          value: rows.filter(
            (r) =>
              !Number(r.assignments) &&
              !Number(r.graded) &&
              !Number(r.attendance_days),
          ).length,
          fmt: 'int',
        },
      ],
      columns: [
        { key: 'name', label: 'Teacher' },
        { key: 'branch', label: 'Branch' },
        { key: 'assignments', label: 'Assignments created', fmt: 'int' },
        { key: 'graded', label: 'Graded', fmt: 'int' },
        { key: 'turnaround', label: 'Avg grading turnaround', fmt: 'hours' },
        { key: 'attendance_days', label: 'Class-days marked', fmt: 'int' },
      ],
      rows,
      chart: { title: 'Assignments created', x: 'name', y: 'assignments' },
    };
  },
};

const enrolment: ReportDef = {
  key: 'enrolment',
  title: 'Enrolment & seats',
  description:
    'Students per class or branch, and the seats used against the plan limits.',
  roles: ADMINS,
  filters: [
    {
      name: 'by',
      label: 'Group by',
      type: 'select',
      options: [
        ['class', 'Class'],
        ['branch', 'Branch'],
      ],
    },
    BRANCH,
    GRADE,
  ],
  async run(c) {
    const s = scope(c);
    const by = c.f.by ?? 'class';
    const bm = isBranchManager(c.actor);
    const rows =
      by === 'branch'
        ? await query(
            c.db,
            sql`select coalesce(b.name, 'No branch') as name,
              count(*) filter (where users.role = 'student') as students,
              count(*) filter (where users.role = 'teacher') as teachers,
              (select count(*) from classes k where k.branch_id is not distinct from b.id and k.id in (${s.classes})) as classes
              from users left join branches b on b.id = users.branch_id
              where ${adminUsers(c.actor)} and users.role in ('student', 'teacher')
                ${s.branch !== null ? sql`and users.branch_id = ${s.branch}` : sql``}
              group by b.id, b.name order by b.name nulls last, b.id`,
          )
        : await query(
            c.db,
            sql`select ${label('c')} as name, coalesce(b.name, '—') as branch, c.academic_year, t.name as teacher,
              (select count(*) from class_student cs where cs.class_id = c.id and cs.student_id in (${s.students})) as students
              from classes c left join branches b on b.id = c.branch_id left join users t on t.id = c.class_teacher_id
              where c.id in (${s.classes}) order by c.grade, c.section, c.id`,
          );
    const [school] = await query(
      c.db,
      sql`select max_students, max_teachers,
        (select count(*) from users where school_id = ${s.schoolId} and role = 'student') as students,
        (select count(*) from users where school_id = ${s.schoolId} and role = 'teacher') as teachers
        from schools where id = ${s.schoolId}`,
    );
    const [mine] = await query(
      c.db,
      sql`select (select count(*) from (${s.students}) x) as students,
        (select count(*) from classes where id in (${s.classes})) as classes,
        (select count(*) from (${s.students}) x where id not in (select student_id from class_student)) as unassigned`,
    );
    return {
      summary: [
        { label: 'Students', value: Number(mine.students), fmt: 'int' },
        { label: 'Classes', value: Number(mine.classes), fmt: 'int' },
        { label: 'Not in a class', value: Number(mine.unassigned), fmt: 'int' },
        // seats are the institution's: a branch manager sees its own counts, not the limits
        ...(bm
          ? []
          : [
              {
                label: 'Student seats used',
                value: `${school.students} of ${school.max_students}`,
              },
              {
                label: 'Teacher seats used',
                value: `${school.teachers} of ${school.max_teachers}`,
              },
              {
                label: 'Seats used',
                value: pct(
                  Number(school.students),
                  Number(school.max_students),
                ),
                fmt: 'pct' as const,
              },
            ]),
      ],
      columns: [
        { key: 'name', label: by === 'branch' ? 'Branch' : 'Class' },
        ...(by === 'branch'
          ? [
              { key: 'students', label: 'Students', fmt: 'int' as const },
              { key: 'teachers', label: 'Teachers', fmt: 'int' as const },
              { key: 'classes', label: 'Classes', fmt: 'int' as const },
            ]
          : [
              { key: 'branch', label: 'Branch' },
              { key: 'academic_year', label: 'Academic year' },
              { key: 'teacher', label: 'Class teacher' },
              { key: 'students', label: 'Students', fmt: 'int' as const },
            ]),
      ],
      rows,
      chart: { title: 'Students', x: 'name', y: 'students' },
    };
  },
};

const fees: ReportDef = {
  key: 'fees',
  title: 'Fees & billing',
  description:
    "The institution's own plan payments: collected, failed, refunded and pending.",
  roles: [Role.Admin],
  dates: { days: 365 },
  filters: [
    {
      name: 'status',
      label: 'Status',
      type: 'select',
      options: [
        ['paid', 'Paid'],
        ['pending', 'Pending'],
        ['failed', 'Failed'],
        ['refunded', 'Refunded'],
      ],
    },
  ],
  async run(c) {
    const s = scope(c);
    const rows = await query(
      c.db,
      sql`select to_char(p.created_at + interval '5 hours 30 minutes', 'YYYY-MM-DD') as date, p.plan, p.gateway, coalesce(p.method, '—') as method,
        p.amount_paise as amount, p.currency, p.status,
        to_char(p.period_start, 'YYYY-MM-DD') as period_start, to_char(p.period_end, 'YYYY-MM-DD') as period_end,
        (select i.number from invoices i where i.payment_id = p.id order by i.id limit 1) as invoice
      from payments p
      where p.school_id = ${s.schoolId} and ${inWindow('p.created_at', c)}
        ${c.f.status ? sql`and p.status = ${c.f.status}` : sql``}
      order by p.created_at desc, p.id desc`,
    );
    const by = (st: string) =>
      rows
        .filter((r) => r.status === st)
        .reduce((n, r) => n + Number(r.amount), 0);
    return {
      summary: [
        { label: 'Paid', value: by('paid'), fmt: 'paise' },
        { label: 'Pending', value: by('pending'), fmt: 'paise' },
        { label: 'Failed', value: by('failed'), fmt: 'paise' },
        { label: 'Refunded', value: by('refunded'), fmt: 'paise' },
        { label: 'Payments', value: rows.length, fmt: 'int' },
      ],
      columns: [
        { key: 'date', label: 'Date', fmt: 'date' },
        { key: 'plan', label: 'Plan' },
        { key: 'gateway', label: 'Gateway' },
        { key: 'method', label: 'Method' },
        { key: 'amount', label: 'Amount', fmt: 'paise' },
        { key: 'status', label: 'Status' },
        { key: 'period_start', label: 'Period from', fmt: 'date' },
        { key: 'period_end', label: 'Period to', fmt: 'date' },
        { key: 'invoice', label: 'Invoice' },
      ],
      rows,
    };
  },
};

export const ADMIN_REPORTS: ReportDef[] = [
  attendance,
  academics,
  assignments,
  progress,
  teachers,
  enrolment,
  fees,
];
