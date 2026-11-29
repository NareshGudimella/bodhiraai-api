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
  audit_logs,
  boards,
  personal_access_tokens,
  schools,
  subjects,
  syllabi,
  users,
} from '../src/db/schema';

loadEnv();

const tag = randomBytes(3).toString('hex');

/** not in legacy (2026-11-28): boards, and syllabi by board, class, optional year and term. */
describe('Curriculum: boards and syllabi (e2e)', () => {
  let app: NestExpressApplication;
  let db: Db;
  const t: Record<string, string> = {};
  const http = () => request(app.getHttpServer());
  const as = (who: string) => ({ Authorization: `Bearer ${t[who]}` });
  const get = (who: string, path: string) =>
    http().get(`/api/v1${path}`).set(as(who));
  const post = (who: string, path: string, body: object = {}) =>
    http().post(`/api/v1${path}`).set(as(who)).send(body);
  const patch = (who: string, path: string, body: object = {}) =>
    http().patch(`/api/v1${path}`).set(as(who)).send(body);
  const code = `TST_${tag}`.toUpperCase();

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
    for (const [who, role] of [
      ['super', 'super_admin'],
      ['cm', 'content_manager'],
      ['sales', 'sales'],
    ] as const) {
      const [u] = await db
        .insert(users)
        .values({
          name: `CU ${who}`,
          email: `cu-${tag}-${who}@bodhira.test`,
          password: 'x',
          role,
          status: 'active',
          created_at: now,
          updated_at: now,
        })
        .returning();
      t[who] = await tokens.issue(u, 'e2e', [`role:${role}`]);
    }
  });

  afterAll(async () => {
    if (db) {
      await db.delete(subjects).where(like(subjects.name, `Lib ${tag}`));
      await db.delete(syllabi).where(like(syllabi.board, `TST\\_${tag}%`));
      await db.delete(boards).where(like(boards.code, `TST\\_${tag}%`));
      const mine = await db
        .select({ id: users.id })
        .from(users)
        .where(like(users.email, `cu-${tag}-%`));
      const ids = mine.map((r) => r.id);
      if (ids.length) {
        await db.delete(audit_logs).where(inArray(audit_logs.user_id, ids));
        await db
          .delete(personal_access_tokens)
          .where(inArray(personal_access_tokens.tokenable_id, ids));
        await db.delete(users).where(inArray(users.id, ids));
      }
    }
    await app?.close();
  });

  let boardId: number;

  describe('boards', () => {
    it('lists the built-in boards to super admin and content manager only', async () => {
      for (const who of ['super', 'cm']) {
        const { body } = await get(who, '/super/boards').expect(200);
        const codes = body.data.map((b: { code: string }) => b.code);
        expect(codes).toEqual(
          expect.arrayContaining(['CBSE', 'ICSE', 'NIOS', 'IB', 'STATE_AP']),
        );
        expect(body.data[0]).toEqual(
          expect.objectContaining({ type: 'national', is_active: true }),
        );
      }
      await get('sales', '/super/boards').expect(403);
      await post('sales', '/super/boards', {}).expect(403);
      await patch('sales', '/super/boards/1', {}).expect(403);
    });

    it('creates, edits and deactivates a board (audited)', async () => {
      await post('super', '/super/boards', { code: 'bad code!' }).expect(422);
      const res = await post('cm', '/super/boards', {
        code: code.toLowerCase(),
        name: 'Test Board',
        type: 'other',
      }).expect(201);
      expect(res.body.data.code).toBe(code);
      boardId = res.body.data.id;
      await post('super', '/super/boards', {
        code,
        name: 'Again',
        type: 'other',
      }).expect(422);
      await post('super', '/super/boards', {
        code: `${code}X`,
        name: 'Bad type',
        type: 'galactic',
      }).expect(422);
      const up = await patch('super', `/super/boards/${boardId}`, {
        name: 'Test Board 2',
        type: 'state',
        state: 'Goa',
        code: 'IGNORED',
      }).expect(200);
      expect(up.body.data).toEqual(
        expect.objectContaining({
          code,
          name: 'Test Board 2',
          type: 'state',
          state: 'Goa',
        }),
      );
      const audits = await db.query.audit_logs.findMany({
        where: (a, { like: l }) => l(a.action, 'board.%'),
      });
      expect(audits.length).toBeGreaterThanOrEqual(2);
      await get('super', '/super/boards/999999999').expect(404);
    });
  });

  describe('syllabi', () => {
    const mk = (body: object) =>
      post('super', '/super/syllabi', { board: code, ...body });

    it('creates with and without year and term, defaulting the name', async () => {
      const plain = await mk({ grade: '10' }).expect(201);
      expect(plain.body.message).toBe(
        `Syllabus 'Test Board 2 · Class 10' created.`,
      );
      const termed = await mk({
        grade: '10',
        academic_year: '2025-26',
        term: 'Semester 1',
        name: 'Custom name',
      }).expect(201);
      expect(termed.body.data.slug).not.toBe(plain.body.data.slug);
      const show = await get('super', `/super/syllabi/${termed.body.data.id}`);
      expect(show.body.data.syllabus).toEqual(
        expect.objectContaining({
          board: code,
          grade: '10',
          name: 'Custom name',
          academic_year: '2025-26',
          term: 'Semester 1',
        }),
      );
      const list = await get('super', '/super/syllabi').expect(200);
      const mine = list.body.data.filter(
        (s: { board: string }) => s.board === code,
      );
      expect(mine).toHaveLength(2);
      expect(mine.find((s: { term: string | null }) => !s.term)).toEqual(
        expect.objectContaining({ academic_year: null, term: null }),
      );
    });

    it('answers 422 for a duplicate, with or without year and term', async () => {
      const dup = await mk({ grade: '10' }).expect(422);
      expect(dup.body.errors).toEqual({
        grade: ['This syllabus already exists.'],
      });
      await mk({
        grade: '10',
        academic_year: '2025-26',
        term: 'Semester 1',
      }).expect(422);
      await mk({
        grade: '10',
        academic_year: '2025-26',
        term: 'Semester 2',
      }).expect(201);
    });

    it('validates board, grade, year and term', async () => {
      const keys = async (body: object) =>
        Object.keys((await mk(body).expect(422)).body.errors);
      expect(await keys({ grade: '13' })).toEqual(['grade']);
      expect(await keys({ grade: '0' })).toEqual(['grade']);
      expect(await keys({ grade: '3', academic_year: '2025' })).toEqual([
        'academic_year',
      ]);
      expect(await keys({ grade: '3', academic_year: '2025-27' })).toEqual([
        'academic_year',
      ]);
      expect(await keys({ grade: '3', term: 'x'.repeat(41) })).toEqual([
        'term',
      ]);
      await post('super', '/super/syllabi', {
        board: 'NO_SUCH_BOARD',
        grade: '3',
      }).expect(422);
      // 11 and 12 stay possible
      await mk({ grade: '12' }).expect(201);
    });

    it('refuses an inactive board for new syllabi, and a duplicate on edit', async () => {
      const list = await get('super', '/super/syllabi');
      const a = list.body.data.find(
        (s: { board: string; grade: string; term: string | null }) =>
          s.board === code && s.grade === '10' && !s.term,
      );
      await patch('super', `/super/syllabi/${a.id}`, {
        board: code,
        grade: '10',
        academic_year: '2025-26',
        term: 'Semester 2',
      }).expect(422);
      const ok = await patch('super', `/super/syllabi/${a.id}`, {
        board: code,
        grade: '10',
        term: 'Term 1',
      }).expect(200);
      expect(ok.body.message).toBe('Syllabus updated.');
      await patch('super', `/super/boards/${boardId}`, {
        is_active: false,
      }).expect(200);
      await mk({ grade: '4' }).expect(422);
      // an existing syllabus on the switched-off board can still be edited
      await patch('super', `/super/syllabi/${a.id}`, {
        board: code,
        grade: '10',
        term: 'Term 1',
        description: 'still editable',
      }).expect(200);
    });

    it('counts library subjects apart from institution copies', async () => {
      // the test before switches the board off
      await patch('super', `/super/boards/${boardId}`, {
        is_active: true,
      }).expect(200);
      const s = await mk({ grade: '5' }).expect(201);
      await post('super', `/super/syllabi/${s.body.data.id}/subjects`, {
        name: `Lib ${tag}`,
      }).expect(201);
      const [school] = await db
        .select({ id: schools.id })
        .from(schools)
        .limit(1);
      const [copy] = await db
        .insert(subjects)
        .values({
          school_id: school.id,
          syllabus_id: BigInt(s.body.data.id),
          name: `Copy ${tag}`,
          slug: `copy-${tag}`,
          grade: '5',
        })
        .returning({ id: subjects.id });
      try {
        const list = await get('super', '/super/syllabi').expect(200);
        const row = list.body.data.find(
          (x: { id: number }) => x.id === s.body.data.id,
        );
        expect(row).toEqual(
          expect.objectContaining({
            subjects_count: 2,
            library_subjects_count: 1,
          }),
        );
      } finally {
        await db.delete(subjects).where(eq(subjects.id, copy.id));
      }
    });

    it('keeps the existing endpoints and the sign-up options working', async () => {
      await get('cm', '/super/syllabi').expect(200);
      await get('sales', '/super/syllabi').expect(403);
      const reg = await http().get('/api/v1/auth/register/student').expect(200);
      expect(reg.body.data.syllabi[0]).toEqual(
        expect.objectContaining({
          board: expect.any(String),
          board_name: expect.any(String),
          syllabi: expect.any(Array),
        }),
      );
    });
  });
});
