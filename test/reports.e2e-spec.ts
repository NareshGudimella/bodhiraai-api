process.env.TZ = 'UTC';

import { randomBytes } from 'node:crypto';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { eq, inArray, like } from 'drizzle-orm';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { TokenService } from '../src/auth/token.service';
import { loadEnv } from '../src/config/env';
import { DB, type Db } from '../src/db/db';
import {
  ai_chat_messages,
  ai_chat_sessions,
  assignment_submissions,
  assignments,
  attendance,
  branches,
  class_student,
  classes,
  payments,
  personal_access_tokens,
  quiz_attempts,
  quizzes,
  schools,
  users,
} from '../src/db/schema';

loadEnv();
jest.setTimeout(60_000);

const tag = randomBytes(3).toString('hex');
const DAY = 86_400_000;
const ymd = (t: number) => new Date(t).toISOString().slice(0, 10);
const NOW = Date.now();

/**
 * not in legacy (2026-12-05): the Super Admin's and the institution admin's reports (owner items 14 and 15).
 * Seeds two tagged schools (A with two branches, B) and removes everything it created.
 */
describe('Reports (e2e)', () => {
  let app: NestExpressApplication;
  let db: Db;
  const t: Record<string, string> = {};
  const id: Record<string, bigint> = {};
  const email = (k: string) => `rep-${tag}-${k}@bodhira.test`;
  const as = (who: string) => ({ Authorization: `Bearer ${t[who]}` });
  const get = (who: string, path: string) =>
    request(app.getHttpServer()).get(`/api/v1${path}`).set(as(who));
  const GW = `rp${tag}`;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = configureApp(
      moduleRef.createNestApplication<NestExpressApplication>(),
    );
    await app.init();
    db = app.get<Db>(DB);
    const tokens = app.get(TokenService);
    const now = new Date();
    const stamp = { created_at: now, updated_at: now };
    const user = async (
      k: string,
      role: string,
      extra: Partial<typeof users.$inferInsert> = {},
    ) => {
      const [u] = await db
        .insert(users)
        .values({
          name: `Rep ${k} ${tag}`,
          email: email(k),
          password: 'x',
          role,
          status: 'active',
          ...stamp,
          ...extra,
        })
        .returning();
      id[k] = u.id;
      t[k] = await tokens.issue(u, 'e2e', [`role:${role}`]);
      return u;
    };
    await user('super', 'super_admin');
    await user('accounts', 'accounts');
    const sales = await user('sales', 'sales');
    await user('otherSales', 'sales');
    const school = async (k: string, extra: object) => {
      const [s] = await db
        .insert(schools)
        .values({
          name: `Rep School ${k} ${tag}`,
          slug: `rep-${k}-${tag}`,
          code: `R${k}${tag}`.slice(0, 12),
          max_students: 10,
          ...stamp,
          ...extra,
        })
        .returning();
      id[`school${k}`] = s.id;
      return s;
    };
    // A's name starts with "=": the CSV must neutralise it.
    const a = await school('A', {
      name: `=SUM(1) Rep A ${tag}`,
      plan: 'pro',
      created_by: sales.id,
      plan_expires_at: new Date(ymd(NOW + 10 * DAY)),
    });
    const b = await school('B', { plan: 'starter' });
    for (const k of ['A1', 'A2']) {
      const [br] = await db
        .insert(branches)
        .values({ school_id: a.id, name: `Br ${k} ${tag}`, ...stamp })
        .returning();
      id[`branch${k}`] = br.id;
    }
    await user('admin', 'admin', { school_id: a.id });
    await user('bm', 'branch_manager', {
      school_id: a.id,
      branch_id: id.branchA1,
    });
    await user('adminB', 'admin', { school_id: b.id });
    await user('teacher', 'teacher', {
      school_id: a.id,
      branch_id: id.branchA1,
    });
    await user('s1', 'student', { school_id: a.id, branch_id: id.branchA1 });
    await user('s2', 'student', { school_id: a.id, branch_id: id.branchA2 });
    await user('sB', 'student', { school_id: b.id });
    await user('student', 'student', { school_id: a.id });
    const cls = async (k: string, schoolId: bigint, branchId?: bigint) => {
      const [c] = await db
        .insert(classes)
        .values({
          school_id: schoolId,
          branch_id: branchId ?? null,
          grade: '7',
          section: k,
          academic_year: tag,
          ...stamp,
        })
        .returning();
      id[`class${k}`] = c.id;
    };
    await cls('A1', a.id, id.branchA1);
    await cls('A2', a.id, id.branchA2);
    await cls('B', b.id);
    await db.insert(class_student).values([
      { class_id: id.classA1, student_id: id.s1, ...stamp },
      { class_id: id.classA2, student_id: id.s2, ...stamp },
      { class_id: id.classB, student_id: id.sB, ...stamp },
    ]);
    // Attendance: s1 3 of 4 present (late counts) = 75%; s2 0 of 2; sB 1 of 1.
    const att = (
      cl: string,
      st: string,
      who: string,
      days: number,
      s: string,
    ) => ({
      class_id: id[cl],
      student_id: id[st],
      date: new Date(NOW - days * DAY),
      status: s,
      ...stamp,
      remarks: who,
    });
    await db
      .insert(attendance)
      .values([
        att('classA1', 's1', 'x', 1, 'present'),
        att('classA1', 's1', 'x', 2, 'present'),
        att('classA1', 's1', 'x', 3, 'absent'),
        att('classA1', 's1', 'x', 4, 'late'),
        att('classA2', 's2', 'x', 1, 'absent'),
        att('classA2', 's2', 'x', 2, 'absent'),
        att('classB', 'sB', 'x', 1, 'present'),
      ]);
    const [qz] = await db
      .insert(quizzes)
      .values({
        school_id: a.id,
        title: `Rep quiz ${tag}`,
        total_marks: 100,
        pass_marks: 50,
        is_published: true,
        ...stamp,
      })
      .returning();
    id.quiz = qz.id;
    const attempt = (st: string, score: number) => ({
      quiz_id: qz.id,
      student_id: id[st],
      status: 'submitted',
      score,
      total_marks: 100,
      submitted_at: new Date(NOW - DAY),
      started_at: new Date(NOW - DAY),
      ...stamp,
    });
    await db
      .insert(quiz_attempts)
      .values([
        attempt('s1', 80),
        attempt('s1', 40),
        attempt('s2', 70),
        attempt('sB', 100),
      ]);
    const asg = async (k: string, clId: string, due: number) => {
      const [x] = await db
        .insert(assignments)
        .values({
          class_id: id[clId],
          teacher_id: id.teacher,
          title: `Rep asg ${k} ${tag}`,
          due_date: new Date(NOW - due * DAY),
          is_published: true,
          ...stamp,
        })
        .returning();
      id[`asg${k}`] = x.id;
    };
    await asg('1', 'classA1', 3);
    await asg('2', 'classA2', 3);
    // s1 hands in late (due 3 days ago, submitted yesterday) and is graded 2 hours later by the teacher.
    await db.insert(assignment_submissions).values({
      assignment_id: id.asg1,
      student_id: id.s1,
      status: 'graded',
      score: 9,
      graded_by: id.teacher,
      submitted_at: new Date(NOW - DAY),
      graded_at: new Date(NOW - DAY + 2 * 3_600_000),
      ...stamp,
    });
    const pay = (
      extra: Omit<typeof payments.$inferInsert, 'gateway' | 'plan'> &
        Partial<Pick<typeof payments.$inferInsert, 'plan'>>,
    ): typeof payments.$inferInsert => ({
      gateway: GW,
      plan: 'pro',
      currency: 'INR',
      kind: 'school',
      created_at: now,
      updated_at: now,
      ...extra,
    });
    await db.insert(payments).values([
      pay({ school_id: a.id, amount_paise: 10000n, status: 'paid' }),
      pay({ school_id: a.id, amount_paise: 5000n, status: 'failed' }),
      pay({ school_id: b.id, amount_paise: 7000n, status: 'paid' }),
      pay({
        school_id: null,
        user_id: id.student,
        kind: 'individual',
        plan: 'individual_basic',
        amount_paise: 3000n,
        status: 'refunded',
      }),
    ]);
    const [cs] = await db
      .insert(ai_chat_sessions)
      .values({ user_id: id.s1, title: 'rep', ...stamp })
      .returning();
    id.session = cs.id;
    await db.insert(ai_chat_messages).values([
      { session_id: cs.id, role: 'user', content: 'hi', tokens: 100, ...stamp },
      {
        session_id: cs.id,
        role: 'assistant',
        content: 'yo',
        tokens: 50,
        ...stamp,
      },
    ]);
  });

  afterAll(async () => {
    if (!db) return;
    const mine = await db
      .select({ id: users.id })
      .from(users)
      .where(like(users.email, `rep-${tag}-%`));
    const uids = mine.map((u) => u.id);
    const sids = [id.schoolA, id.schoolB].filter(Boolean);
    if (id.session) {
      await db
        .delete(ai_chat_messages)
        .where(eq(ai_chat_messages.session_id, id.session));
      await db
        .delete(ai_chat_sessions)
        .where(eq(ai_chat_sessions.id, id.session));
    }
    await db.delete(payments).where(like(payments.gateway, `${GW}%`));
    if (uids.length) {
      await db
        .delete(assignment_submissions)
        .where(inArray(assignment_submissions.student_id, uids));
      await db
        .delete(quiz_attempts)
        .where(inArray(quiz_attempts.student_id, uids));
      await db.delete(attendance).where(inArray(attendance.student_id, uids));
      await db
        .delete(class_student)
        .where(inArray(class_student.student_id, uids));
    }
    const asgIds = [id.asg1, id.asg2].filter(Boolean);
    if (asgIds.length)
      await db.delete(assignments).where(inArray(assignments.id, asgIds));
    if (id.quiz) await db.delete(quizzes).where(eq(quizzes.id, id.quiz));
    if (uids.length) {
      await db
        .delete(personal_access_tokens)
        .where(inArray(personal_access_tokens.tokenable_id, uids));
      await db
        .update(classes)
        .set({ class_teacher_id: null })
        .where(inArray(classes.school_id, sids));
    }
    if (sids.length)
      await db.delete(classes).where(inArray(classes.school_id, sids));
    if (uids.length) await db.delete(users).where(inArray(users.id, uids));
    if (sids.length) await db.delete(schools).where(inArray(schools.id, sids)); // branches cascade
    await app.close();
  });

  const summary = (
    body: { data: { summary: { label: string; value: unknown }[] } },
    label: string,
  ) => body.data.summary.find((s) => s.label === label)?.value;

  describe('roles', () => {
    it('the catalogue lists each role its own reports', async () => {
      const keys = async (who: string, path: string) =>
        ((await get(who, path).expect(200)).body.data as { key: string }[]).map(
          (r) => r.key,
        );
      expect(await keys('super', '/super/reports')).toEqual([
        'institutions',
        'growth',
        'revenue',
        'subscriptions',
        'engagement',
        'ai-usage',
        'referrals',
      ]);
      expect(await keys('accounts', '/super/reports')).toEqual([
        'revenue',
        'subscriptions',
      ]);
      expect(await keys('sales', '/super/reports')).toEqual([
        'institutions',
        'growth',
        'referrals',
      ]);
      expect(await keys('admin', '/admin/reports')).toContain('fees');
      expect(await keys('bm', '/admin/reports')).not.toContain('fees');
    });
    it('another role gets 403, an unknown report 404', async () => {
      await get('accounts', '/super/reports/institutions').expect(403);
      await get('sales', '/super/reports/revenue').expect(403);
      await get('sales', '/super/reports/revenue.csv').expect(403);
      await get('admin', '/super/reports').expect(403);
      await get('super', '/admin/reports').expect(403);
      await get('teacher', '/admin/reports/attendance').expect(403);
      await get('student', '/admin/reports').expect(403);
      await get('bm', '/admin/reports/fees').expect(403);
      await get('super', '/super/reports/nope').expect(404);
    });
  });

  describe('filters', () => {
    it('validates dates and the range', async () => {
      const r = await get(
        'super',
        '/super/reports/growth?from=2026-13-01',
      ).expect(422);
      expect((r.body as { errors: object }).errors).toHaveProperty('from');
      await get(
        'super',
        '/super/reports/growth?from=2026-01-01&to=2027-06-01',
      ).expect(422);
      await get(
        'super',
        '/super/reports/growth?from=2026-05-02&to=2026-05-01',
      ).expect(422);
      await get('super', '/super/reports/growth?group=year').expect(422);
      await get('super', '/super/reports/growth?per_page=500').expect(422);
      await get('admin', '/admin/reports/attendance?class=abc').expect(422);
    });
  });

  describe('Super Admin reports', () => {
    it('institutions: seats, plan, expiry, and the CSV is formula safe', async () => {
      const res = await get(
        'super',
        `/super/reports/institutions?plan=pro`,
      ).expect(200);
      const row = (
        res.body.data.rows as {
          name: string;
          students: number;
          teachers: number;
          seats_pct: number;
          plan_expires_at: string;
          branches: number;
        }[]
      ).find((r) => r.name.includes(`Rep A ${tag}`))!;
      expect(row).toMatchObject({
        students: 3,
        teachers: 1,
        branches: 2,
        seats_pct: 30,
        plan_expires_at: ymd(NOW + 10 * DAY),
      });
      expect(res.body.meta).toMatchObject({
        report: 'institutions',
        current_page: 1,
      });
      const csv = await get('super', '/super/reports/institutions.csv').expect(
        200,
      );
      expect(csv.headers['content-type']).toContain('text/csv');
      expect(csv.text).toContain(`'=SUM(1) Rep A ${tag}`);
      expect(csv.text).not.toMatch(/^=SUM/m);
    });
    it('sales sees only the institutions it created, without plan fields', async () => {
      const res = await get('sales', '/super/reports/institutions').expect(200);
      const rows = res.body.data.rows as { name: string; plan: unknown }[];
      expect(rows).toHaveLength(1);
      expect(rows[0].name).toContain(`Rep A ${tag}`);
      expect(rows[0].plan).toBeNull();
      const other = await get(
        'otherSales',
        '/super/reports/institutions',
      ).expect(200);
      expect(other.body.data.rows).toHaveLength(0);
    });
    it('growth: new people per period, scoped for sales', async () => {
      const q = `from=${ymd(NOW - DAY)}&to=${ymd(NOW)}&group=day`;
      const res = await get(
        'super',
        `/super/reports/growth?${q}&institution=${id.schoolA}`,
      ).expect(200);
      expect(summary(res.body, 'New institutions')).toBe(1);
      expect(summary(res.body, 'New students')).toBe(3);
      expect(summary(res.body, 'New teachers')).toBe(1);
      const sales = await get(
        'sales',
        `/super/reports/growth?${q}&institution=${id.schoolB}`,
      ).expect(200);
      expect(summary(sales.body, 'New students')).toBe(0);
    });
    it('revenue: collected, failed and refunded from the ledger, by group', async () => {
      const res = await get(
        'accounts',
        `/super/reports/revenue?gateway=${GW}&by=kind`,
      ).expect(200);
      expect(summary(res.body, 'Collected')).toBe(17000);
      expect(summary(res.body, 'Failed')).toBe(5000);
      expect(summary(res.body, 'Refunded')).toBe(3000);
      const rows = res.body.data.rows as { grp: string; collected: number }[];
      expect(rows.find((r) => r.grp === 'School')!.collected).toBe(17000);
      const one = await get(
        'super',
        `/super/reports/revenue?gateway=${GW}&by=institution&institution=${id.schoolA}`,
      ).expect(200);
      expect(summary(one.body, 'Collected')).toBe(10000);
      const csv = await get(
        'super',
        `/super/reports/revenue.csv?gateway=${GW}&by=plan`,
      ).expect(200);
      expect(csv.text).toContain('170.00'); // paise as rupees
    });
    it('subscriptions: an institution expiring in 10 days', async () => {
      const res = await get(
        'accounts',
        `/super/reports/subscriptions?kind=institution&state=expiring&days=30&institution=${id.schoolA}`,
      ).expect(200);
      expect(res.body.data.rows).toHaveLength(1);
      const none = await get(
        'super',
        `/super/reports/subscriptions?kind=institution&state=expiring&days=5&institution=${id.schoolA}`,
      ).expect(200);
      expect(none.body.data.rows).toHaveLength(0);
    });
    it('engagement and AI usage: per institution', async () => {
      const eng = await get(
        'super',
        `/super/reports/engagement?institution=${id.schoolA}`,
      ).expect(200);
      expect(summary(eng.body, 'Tests attempted')).toBe(3);
      const ai = await get(
        'super',
        `/super/reports/ai-usage?institution=${id.schoolA}`,
      ).expect(200);
      expect(summary(ai.body, 'Tokens')).toBe(150);
      expect(summary(ai.body, 'Messages')).toBe(2);
      expect(summary(ai.body, 'Sessions')).toBe(1);
    });
  });

  describe('School Admin reports', () => {
    it('attendance: percent present per class and student, low list, no other school', async () => {
      const res = await get('admin', '/admin/reports/attendance').expect(200);
      const rows = res.body.data.rows as {
        class: string;
        pct: number;
        records: number;
      }[];
      expect(rows.map((r) => r.class)).toEqual([
        'Grade 7 - A1',
        'Grade 7 - A2',
      ]);
      expect(rows[0]).toMatchObject({ pct: 75, records: 4 });
      expect(rows[1].pct).toBe(0);
      expect(summary(res.body, 'Records')).toBe(6);
      const low = await get(
        'admin',
        '/admin/reports/attendance?by=student&low=1&threshold=80',
      ).expect(200);
      expect(
        (low.body.data.rows as { pct: number }[]).map((r) => r.pct),
      ).toEqual([0, 75]);
      const only = await get(
        'admin',
        '/admin/reports/attendance?by=student&low=1&threshold=50',
      ).expect(200);
      expect(only.body.data.rows).toHaveLength(1);
      // school B's class, asked for by school A's admin: nothing
      const x = await get(
        'admin',
        `/admin/reports/attendance?class=${id.classB}`,
      ).expect(200);
      expect(x.body.data.rows).toHaveLength(0);
      const b = await get('adminB', '/admin/reports/attendance').expect(200);
      expect(
        (b.body.data.rows as { class: string }[]).map((r) => r.class),
      ).toEqual(['Grade 7 - B']);
    });
    it('a branch manager sees its own branch only', async () => {
      const res = await get('bm', '/admin/reports/attendance').expect(200);
      expect(
        (res.body.data.rows as { class: string }[]).map((r) => r.class),
      ).toEqual(['Grade 7 - A1']);
      // a branch filter cannot widen it
      const wide = await get(
        'bm',
        `/admin/reports/attendance?branch=${id.branchA2}`,
      ).expect(200);
      expect(
        (wide.body.data.rows as { class: string }[]).map((r) => r.class),
      ).toEqual(['Grade 7 - A1']);
      const stu = await get('bm', '/admin/reports/progress').expect(200);
      expect(
        (stu.body.data.rows as { name: string }[]).map((r) => r.name),
      ).toEqual([`Rep s1 ${tag}`]);
      const enr = await get('bm', '/admin/reports/enrolment').expect(200);
      expect(enr.body.data.rows).toHaveLength(1);
      expect(summary(enr.body, 'Student seats used')).toBeUndefined();
      const branch = await get(
        'admin',
        `/admin/reports/attendance?branch=${id.branchA2}`,
      ).expect(200);
      expect(
        (branch.body.data.rows as { class: string }[]).map((r) => r.class),
      ).toEqual(['Grade 7 - A2']);
    });
    it('academic performance: averages, pass rate, top and lowest', async () => {
      const res = await get(
        'admin',
        '/admin/reports/academics?by=student',
      ).expect(200);
      const rows = res.body.data.rows as {
        name: string;
        attempts: number;
        avg_pct: number;
        pass_rate: number;
        rank: number;
      }[];
      expect(
        rows.map((r) => [r.name, r.attempts, r.avg_pct, r.pass_rate]),
      ).toEqual([
        [`Rep s2 ${tag}`, 1, 70, 100],
        [`Rep s1 ${tag}`, 2, 60, 50],
      ]);
      expect(summary(res.body, 'Tests attempted')).toBe(3);
      const byClass = await get(
        'admin',
        '/admin/reports/academics?by=class',
      ).expect(200);
      expect(
        (byClass.body.data.rows as { name: string; attempts: number }[]).map(
          (r) => [r.name, r.attempts],
        ),
      ).toEqual([
        ['Grade 7 - A1', 2],
        ['Grade 7 - A2', 1],
      ]);
      const bySubject = await get(
        'admin',
        '/admin/reports/academics?by=subject',
      ).expect(200);
      expect(bySubject.body.data.rows).toHaveLength(1);
      const bm = await get('bm', '/admin/reports/academics?by=student').expect(
        200,
      );
      expect(bm.body.data.rows).toHaveLength(1);
    });
    it('assignments: submitted, pending, late and graded', async () => {
      const res = await get('admin', '/admin/reports/assignments').expect(200);
      const rows = res.body.data.rows as {
        name: string;
        submitted: number;
        pending: number;
        late: number;
        graded: number;
      }[];
      expect(
        rows.map((r) => [r.name, r.submitted, r.pending, r.late, r.graded]),
      ).toEqual([
        ['Grade 7 - A1', 1, 0, 1, 1],
        ['Grade 7 - A2', 0, 1, 0, 0],
      ]);
      const stu = await get(
        'admin',
        '/admin/reports/assignments?by=student',
      ).expect(200);
      expect(stu.body.data.rows).toHaveLength(2);
    });
    it('student progress, teacher activity and enrolment', async () => {
      const prog = await get('admin', '/admin/reports/progress').expect(200);
      expect(summary(prog.body, 'Students')).toBe(3);
      const tea = await get('admin', '/admin/reports/teachers').expect(200);
      const row = (
        tea.body.data.rows as {
          name: string;
          assignments: number;
          graded: number;
          turnaround: number;
        }[]
      )[0];
      expect(row).toMatchObject({
        name: `Rep teacher ${tag}`,
        assignments: 2,
        graded: 1,
        turnaround: 2,
      });
      const enr = await get('admin', '/admin/reports/enrolment').expect(200);
      expect(summary(enr.body, 'Student seats used')).toBe('3 of 10');
      expect(summary(enr.body, 'Not in a class')).toBe(1);
      const br = await get(
        'admin',
        '/admin/reports/enrolment?by=branch',
      ).expect(200);
      expect(
        (br.body.data.rows as { students: number }[]).reduce(
          (n, r) => n + r.students,
          0,
        ),
      ).toBe(3);
    });
    it('fees: the institution own payments only, admin only', async () => {
      const res = await get('admin', `/admin/reports/fees`).expect(200);
      const rows = res.body.data.rows as { gateway: string }[];
      expect(rows.filter((r) => r.gateway === GW)).toHaveLength(2);
      expect(summary(res.body, 'Paid')).toBe(10000);
      expect(summary(res.body, 'Failed')).toBe(5000);
      const b = await get('adminB', `/admin/reports/fees`).expect(200);
      expect(summary(b.body, 'Paid')).toBe(7000);
      const csv = await get(
        'admin',
        '/admin/reports/fees.csv?status=paid',
      ).expect(200);
      expect(csv.text.split('\n')[0]).toContain('Amount');
    });
    it('paginates JSON and leaves the CSV whole', async () => {
      const page = await get(
        'admin',
        '/admin/reports/progress?per_page=2&page=2',
      ).expect(200);
      expect(page.body.data.rows).toHaveLength(1);
      expect(page.body.meta).toMatchObject({
        current_page: 2,
        per_page: 2,
        total: 3,
        last_page: 2,
      });
      const csv = await get(
        'admin',
        '/admin/reports/progress.csv?per_page=2',
      ).expect(200);
      expect(csv.text.trim().split('\n')).toHaveLength(4);
    });
  });
});
