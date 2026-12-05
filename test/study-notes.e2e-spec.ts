process.env.TZ = 'UTC';

import { randomBytes } from 'node:crypto';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { and, eq, inArray } from 'drizzle-orm';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { TokenService } from '../src/auth/token.service';
import { loadEnv } from '../src/config/env';
import { DB, type Db } from '../src/db/db';
import {
  branches,
  chapters,
  class_student,
  class_subject,
  classes,
  notifications,
  parent_student,
  personal_access_tokens,
  schools,
  study_notes,
  subjects,
  users,
} from '../src/db/schema';
import type { users as User } from '../src/db/types';
import { stubIntegrations } from './integrations';
import { startS3Stub, STUB_STORAGE, type S3Stub } from './s3-stub';

loadEnv();

const tag = randomBytes(3).toString('hex');
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF');
const DOCX = Buffer.concat([
  Buffer.from([0x50, 0x4b, 0x03, 0x04]),
  Buffer.alloc(40),
]);
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

/**
 * not in legacy (2026-12-05): study notes (owner item 18): who may upload and manage (teacher: own
 * classes and subjects; admin: school; branch manager: branch), who may read (student: own class,
 * published; parent: children), upload rules, soft delete, signed links and notifications.
 * Builds its own schools and removes every row it made. Uploads go to an S3 stub.
 */
describe('Study notes (e2e)', () => {
  let app: NestExpressApplication;
  let db: Db;
  let stub: S3Stub;
  const envBefore: Record<string, string | undefined> = {};
  const createdUsers: bigint[] = [];
  const schoolIds: bigint[] = [];
  const t: Record<string, string> = {};
  const u: Record<string, User> = {};
  let a1: bigint; // class A1 (branch 1), taught by `teacher` (math)
  let a2: bigint; // class A2 (branch 2), taught by `other`
  let math: bigint;
  let sci: bigint;
  let chMath: bigint;
  let chSci: bigint;
  let noteId: bigint;
  let notePublic: string;
  const http = () => request(app.getHttpServer());
  const as = (who: string) => ({ Authorization: `Bearer ${t[who]}` });
  const upload = (
    who: string,
    fields: Record<string, unknown>,
    file?: [Buffer, string],
  ) => {
    const r = http().post('/api/v1/notes').set(as(who));
    for (const [k, v] of Object.entries(fields)) r.field(k, String(v));
    if (file) r.attach('file', file[0], file[1]);
    return r;
  };

  beforeAll(async () => {
    stub = await startS3Stub();
    for (const [k, v] of [
      ['R2_ENDPOINT', stub.endpoint],
      ['PUBLIC_URL', 'http://files.e2e.test'],
    ] as const) {
      envBefore[k] = process.env[k];
      process.env[k] = v;
    }
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = configureApp(
      moduleRef.createNestApplication<NestExpressApplication>(),
    );
    await app.init();
    stubIntegrations(app).set('storage', STUB_STORAGE);
    db = app.get<Db>(DB);
    const tokens = app.get(TokenService);
    const now = new Date();

    const mkSchool = async (name: string) => {
      const [s] = await db
        .insert(schools)
        .values({
          name: `Notes ${name} ${tag}`,
          slug: `notes-${name}-${tag}`,
          code: `N${name}${tag}`.toUpperCase().slice(0, 10),
          created_at: now,
          updated_at: now,
        })
        .returning();
      schoolIds.push(s.id);
      return s;
    };
    const school = await mkSchool('a');
    const school2 = await mkSchool('b');
    const [br1, br2] = await db
      .insert(branches)
      .values(
        ['One', 'Two'].map((n) => ({
          school_id: school.id,
          name: `${n} ${tag}`,
          created_at: now,
          updated_at: now,
        })),
      )
      .returning();

    const mk = async (
      who: string,
      role: string,
      schoolId: bigint,
      branchId?: bigint,
    ) => {
      const [user] = await db
        .insert(users)
        .values({
          name: `${who} ${tag}`,
          email: `notes-${tag}-${who}@bodhira.test`,
          password: 'x',
          role,
          status: 'active',
          school_id: schoolId,
          branch_id: branchId ?? null,
          created_at: now,
          updated_at: now,
        })
        .returning();
      createdUsers.push(user.id);
      u[who] = user;
      t[who] = await tokens.issue(user, 'e2e', [`role:${role}`]);
    };
    await mk('teacher', 'teacher', school.id, br1.id);
    await mk('other', 'teacher', school.id, br2.id);
    await mk('admin', 'admin', school.id);
    await mk('admin2', 'admin', school2.id);
    await mk('bm1', 'branch_manager', school.id, br1.id);
    await mk('bm2', 'branch_manager', school.id, br2.id);
    await mk('s1', 'student', school.id, br1.id);
    await mk('s2', 'student', school.id, br2.id);
    await mk('parent', 'parent', school.id);
    await mk('parent2', 'parent', school.id);
    await db.insert(parent_student).values([
      { parent_id: u.parent.id, student_id: u.s1.id, relation: 'mother' },
      { parent_id: u.parent2.id, student_id: u.s2.id, relation: 'father' },
    ]);

    const subj = async (name: string) =>
      (
        await db
          .insert(subjects)
          .values({
            school_id: school.id,
            name: `${name} ${tag}`,
            slug: `${name}-${tag}`,
            url_slug: `${name}-${tag}`,
            created_at: now,
            updated_at: now,
          })
          .returning()
      )[0].id;
    math = await subj('math');
    sci = await subj('sci');
    const chap = async (subject: bigint, title: string) =>
      (
        await db
          .insert(chapters)
          .values({
            subject_id: subject,
            title,
            slug: `${title}-${tag}`,
            url_slug: `${title}-${tag}`,
            created_at: now,
            updated_at: now,
          })
          .returning()
      )[0].id;
    chMath = await chap(math, 'Algebra');
    chSci = await chap(sci, 'Cells');

    const klass = async (
      schoolId: bigint,
      branchId: bigint | null,
      section: string,
      teacher: bigint,
    ) =>
      (
        await db
          .insert(classes)
          .values({
            school_id: schoolId,
            branch_id: branchId,
            grade: '9',
            section: `${section}${tag}`,
            class_teacher_id: teacher,
            created_at: now,
            updated_at: now,
          })
          .returning()
      )[0].id;
    a1 = await klass(school.id, br1.id, 'A', u.teacher.id);
    a2 = await klass(school.id, br2.id, 'B', u.other.id);
    await klass(school2.id, null, 'C', u.admin2.id);
    await db.insert(class_subject).values([
      { class_id: a1, subject_id: math, teacher_id: u.teacher.id },
      { class_id: a1, subject_id: sci, teacher_id: u.other.id },
      { class_id: a2, subject_id: math, teacher_id: u.other.id },
    ]);
    await db.insert(class_student).values([
      { class_id: a1, student_id: u.s1.id, roll_no: '1' },
      { class_id: a2, student_id: u.s2.id, roll_no: '2' },
    ]);
  });

  afterAll(async () => {
    if (db && createdUsers.length) {
      const ids = (
        await db
          .select({ id: study_notes.id })
          .from(study_notes)
          .where(inArray(study_notes.school_id, schoolIds))
      ).map((r) => r.id);
      await db
        .delete(notifications)
        .where(inArray(notifications.notifiable_id, createdUsers));
      await db
        .delete(personal_access_tokens)
        .where(inArray(personal_access_tokens.tokenable_id, createdUsers));
      if (ids.length)
        await db.delete(study_notes).where(inArray(study_notes.id, ids));
      await db.delete(classes).where(inArray(classes.school_id, schoolIds));
      await db
        .delete(chapters)
        .where(inArray(chapters.subject_id, [math, sci]));
      await db.delete(subjects).where(inArray(subjects.id, [math, sci]));
      await db.delete(users).where(inArray(users.id, createdUsers));
      await db.delete(branches).where(inArray(branches.school_id, schoolIds));
      await db.delete(schools).where(inArray(schools.id, schoolIds));
    }
    for (const [k, v] of Object.entries(envBefore)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await app?.close();
    await stub?.close();
  });

  const base = () => ({
    class_id: a1,
    subject_id: math,
    chapter_id: chMath,
    title: `Algebra ${tag}`,
  });

  it('validates fields, file presence, type, content and size', async () => {
    const empty = await upload('teacher', {}).expect(422);
    expect(empty.body.errors).toEqual({
      class_id: ['The class id field is required.'],
      title: ['The title field is required.'],
    });
    const noFile = await upload('teacher', base()).expect(422);
    expect(noFile.body.errors.file).toEqual(['The file field is required.']);
    const txt = await upload('teacher', base(), [
      Buffer.from('hello'),
      'a.txt',
    ]).expect(422);
    expect(txt.body.errors.file[0]).toMatch(
      /must be a file of type: pdf, doc, ppt/,
    );
    // extension and bytes must agree
    await upload('teacher', base(), [PDF, 'a.docx']).expect(422);
    await upload('teacher', base(), [DOCX, 'a.pdf']).expect(422);
    const big = Buffer.concat([PDF, Buffer.alloc(51 * 1024 * 1024)]);
    const huge = await upload('teacher', base(), [big, 'big.pdf']).expect(422);
    expect(huge.body.errors.file[0]).toMatch(
      /must not be greater than 51200 kilobytes/,
    );
    expect(
      await db.$count(study_notes, inArray(study_notes.school_id, schoolIds)),
    ).toBe(0);
  });

  it('limits a teacher to the classes and subjects they teach', async () => {
    // A2 is not theirs
    await upload('teacher', { ...base(), class_id: a2 }, [PDF, 'a.pdf']).expect(
      403,
    );
    // science in A1 is taught by the other teacher
    const sciRes = await upload(
      'teacher',
      { ...base(), subject_id: sci, chapter_id: chSci },
      [PDF, 'a.pdf'],
    ).expect(422);
    expect(sciRes.body.errors.subject_id).toBeDefined();
    // a chapter of another subject
    const ch = await upload('teacher', { ...base(), chapter_id: chSci }, [
      PDF,
      'a.pdf',
    ]).expect(422);
    expect(ch.body.errors.chapter_id).toBeDefined();
    await upload('student' in u ? 's1' : 's1', base(), [PDF, 'a.pdf']).expect(
      403,
    );
    expect(
      await db.$count(study_notes, inArray(study_notes.school_id, schoolIds)),
    ).toBe(0);
  });

  it('uploads a draft that students do not see, then publishes it with a notification', async () => {
    const res = await upload('teacher', { ...base(), is_published: 0 }, [
      PDF,
      'Algebra Notes.pdf',
    ]).expect(201);
    expect(res.body.data).toMatchObject({
      title: `Algebra ${tag}`,
      class_id: Number(a1),
      subject: `math ${tag}`,
      chapter: 'Algebra',
      file_name: 'Algebra Notes.pdf',
      file_type: 'pdf',
      is_published: false,
    });
    noteId = BigInt(res.body.data.id);
    notePublic = res.body.data.public_id;
    expect(res.body.data.file_url).toMatch(
      /\/files\/notes\/\d+\/.+\?exp=\d+&sig=/,
    );
    const row = await db.query.study_notes.findFirst({
      where: eq(study_notes.id, noteId),
    });
    expect(row).toMatchObject({
      school_id: expect.anything(),
      branch_id: expect.anything(),
    });
    expect(row!.file.startsWith('/files/notes/')).toBe(true);

    const hidden = await http()
      .get('/api/v1/student/notes')
      .set(as('s1'))
      .expect(200);
    expect(hidden.body.data).toEqual([]);
    await http()
      .get(`/api/v1/student/notes/${noteId}`)
      .set(as('s1'))
      .expect(403);
    await http()
      .get(`/api/v1/parent/children/${u.s1.id}/notes`)
      .set(as('parent'))
      .expect(200)
      .expect((r) => expect(r.body.data).toEqual([]));
    expect(
      await db.$count(notifications, eq(notifications.notifiable_id, u.s1.id)),
    ).toBe(0);

    // the public id works as the route key
    const pub = await http()
      .post(`/api/v1/notes/${notePublic}`)
      .set(as('teacher'))
      .field('is_published', '1')
      .expect(201);
    expect(pub.body.data.is_published).toBe(true);
    const n = await db.query.notifications.findMany({
      where: eq(notifications.notifiable_id, u.s1.id),
    });
    expect(n).toHaveLength(1);
    expect(n[0].type).toBe('App\\Notifications\\StudyNotePublished');
    expect(JSON.parse(n[0].data).title).toBe('New study note');
    // not for the other class
    expect(
      await db.$count(notifications, eq(notifications.notifiable_id, u.s2.id)),
    ).toBe(0);
    // saving again does not notify twice
    await http()
      .post(`/api/v1/notes/${noteId}`)
      .set(as('teacher'))
      .field('title', `Algebra ${tag}`)
      .expect(201);
    expect(
      await db.$count(notifications, eq(notifications.notifiable_id, u.s1.id)),
    ).toBe(1);
  });

  it('shows students and parents only their own published notes, with a working signed link', async () => {
    const list = await http()
      .get('/api/v1/student/notes')
      .set(as('s1'))
      .expect(200);
    expect(list.body.data.map((x: { id: number }) => x.id)).toEqual([
      Number(noteId),
    ]);
    const filtered = await http()
      .get(`/api/v1/student/notes?subject_id=${sci}`)
      .set(as('s1'))
      .expect(200);
    expect(filtered.body.data).toEqual([]);
    const found = await http()
      .get('/api/v1/student/notes?search=algebra')
      .set(as('s1'))
      .expect(200);
    expect(found.body.data).toHaveLength(1);
    const one = await http()
      .get(`/api/v1/student/notes/${notePublic}`)
      .set(as('s1'))
      .expect(200);
    const file = new URL(one.body.data.file_url);
    const dl = await http()
      .get(file.pathname + file.search)
      .buffer(true)
      .expect(200);
    expect(Buffer.from(dl.body).equals(PDF)).toBe(true);
    const forged = await http()
      .get(file.pathname + '?exp=1&sig=bad')
      .expect((r) => expect(r.status).toBeGreaterThanOrEqual(400));
    expect(forged.status).not.toBe(200);

    // other class and other roles
    expect(
      (await http().get('/api/v1/student/notes').set(as('s2')).expect(200)).body
        .data,
    ).toEqual([]);
    await http()
      .get(`/api/v1/student/notes/${noteId}`)
      .set(as('s2'))
      .expect(403);
    const kids = await http()
      .get(`/api/v1/parent/children/${u.s1.id}/notes`)
      .set(as('parent'))
      .expect(200);
    expect(kids.body.data).toHaveLength(1);
    await http()
      .get(`/api/v1/parent/children/${u.s1.id}/notes`)
      .set(as('parent2'))
      .expect(403);
    await http().get('/api/v1/notes').set(as('s1')).expect(403);
    await http().get('/api/v1/student/notes').set(as('parent')).expect(403);
  });

  it('scopes staff: teacher own, admin school, branch manager branch', async () => {
    const ids = async (who: string): Promise<number[]> =>
      (
        (await http().get('/api/v1/notes').set(as(who)).expect(200)).body
          .data as { id: number }[]
      ).map((x) => x.id);
    expect(await ids('teacher')).toEqual([Number(noteId)]);
    expect(await ids('other')).toEqual([]);
    expect(await ids('admin')).toEqual([Number(noteId)]);
    expect(await ids('bm1')).toEqual([Number(noteId)]);
    expect(await ids('bm2')).toEqual([]);
    expect(await ids('admin2')).toEqual([]);
    for (const who of ['other', 'bm2', 'admin2']) {
      await http().get(`/api/v1/notes/${noteId}`).set(as(who)).expect(403);
      await http()
        .post(`/api/v1/notes/${noteId}`)
        .set(as(who))
        .field('title', 'x')
        .expect(403);
      await http().delete(`/api/v1/notes/${noteId}`).set(as(who)).expect(403);
    }
    // options follow the same scope
    const opts = async (
      who: string,
    ): Promise<
      { id: number; subjects: { id: number; chapters: unknown[] }[] }[]
    > =>
      (await http().get('/api/v1/notes/options').set(as(who)).expect(200)).body
        .data as never;
    const teacherOpts = await opts('teacher');
    expect(teacherOpts.map((c: { id: number }) => c.id)).toEqual([Number(a1)]);
    expect(teacherOpts[0].subjects.map((s: { id: number }) => s.id)).toEqual([
      Number(math),
    ]);
    expect(teacherOpts[0].subjects[0].chapters).toEqual([
      { id: Number(chMath), title: 'Algebra' },
    ]);
    expect(
      (await opts('admin')).map((c: { id: number }) => c.id).sort(),
    ).toEqual([Number(a1), Number(a2)].sort());
    expect((await opts('bm2')).map((c: { id: number }) => c.id)).toEqual([
      Number(a2),
    ]);

    // admin uploads to any class of the school (science here), a branch manager only to its branch
    const adminNote = await upload(
      'admin',
      {
        class_id: a1,
        subject_id: sci,
        chapter_id: chSci,
        title: `Cells ${tag}`,
      },
      [PNG, 'cells.png'],
    ).expect(201);
    expect(adminNote.body.data.file_type).toBe('png');
    await upload('bm1', { class_id: a2, title: 'x' }, [PDF, 'a.pdf']).expect(
      403,
    );
    await upload('admin2', { class_id: a1, title: 'x' }, [PDF, 'a.pdf']).expect(
      403,
    );
    const bm = await upload('bm2', { class_id: a2, title: `BM ${tag}` }, [
      DOCX,
      'plan.docx',
    ]).expect(201);
    expect(bm.body.data.file_type).toBe('docx');
    // a teacher sees their own only, so the admin's note is not theirs
    await http()
      .get(`/api/v1/notes/${adminNote.body.data.id}`)
      .set(as('teacher'))
      .expect(403);
    // filters
    const q = (
      await http()
        .get(`/api/v1/notes?subject_id=${sci}`)
        .set(as('admin'))
        .expect(200)
    ).body;
    expect(q.data).toHaveLength(1);
    expect(q.meta.total).toBe(1);
    expect(
      (
        await http()
          .get('/api/v1/notes?status=draft')
          .set(as('admin'))
          .expect(200)
      ).body.data,
    ).toEqual([]);
  });

  it('replaces the file, removes the old one, and soft deletes', async () => {
    const before = await db.query.study_notes.findFirst({
      where: eq(study_notes.id, noteId),
    });
    const oldKey = before!.file.replace('/files/', '');
    expect([...stub.objects.keys()].some((k) => k.endsWith(oldKey))).toBe(true);
    const r = await http()
      .post(`/api/v1/notes/${noteId}`)
      .set(as('teacher'))
      .field('title', `Algebra 2 ${tag}`)
      .attach('file', DOCX, 'v2.docx')
      .expect(201);
    expect(r.body.data).toMatchObject({
      file_type: 'docx',
      file_name: 'v2.docx',
      title: `Algebra 2 ${tag}`,
    });
    expect([...stub.objects.keys()].some((k) => k.endsWith(oldKey))).toBe(
      false,
    );
    // a new subject drops the chapter
    const sub = await http()
      .post(`/api/v1/notes/${noteId}`)
      .set(as('admin'))
      .field('subject_id', String(sci))
      .expect(201);
    expect(sub.body.data.chapter_id).toBeNull();
    expect(sub.body.data.subject_id).toBe(Number(sci));

    await http()
      .delete(`/api/v1/notes/${noteId}`)
      .set(as('teacher'))
      .expect(200);
    await http().get(`/api/v1/notes/${noteId}`).set(as('teacher')).expect(404);
    await http()
      .get(`/api/v1/student/notes/${noteId}`)
      .set(as('s1'))
      .expect(404);
    expect(
      (
        await http().get('/api/v1/student/notes').set(as('s1')).expect(200)
      ).body.data.map((x: { id: number }) => x.id),
    ).not.toContain(Number(noteId)); // the admin's note stays
    const row = await db.query.study_notes.findFirst({
      where: and(eq(study_notes.id, noteId)),
    });
    expect(row!.deleted_at).not.toBeNull();
    expect(
      [...stub.objects.keys()].some((k) =>
        k.includes(row!.file.replace('/files/', '')),
      ),
    ).toBe(true);
  });

  it('requires a signed-in staff role', async () => {
    await http().get('/api/v1/notes').expect(401);
    await http().get('/api/v1/notes').set(as('parent')).expect(403);
  });
});
