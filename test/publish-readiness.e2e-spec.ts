import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { loadEnv } from '../src/config/env';
import { DB, type Db } from '../src/db/db';
import { chapters, quizzes, subjects } from '../src/db/schema';

loadEnv();

/**
 * not in legacy (2026-11-29): nothing incomplete can be published (src/content/readiness.ts).
 * Creates one chapter and one quiz in an existing subject and removes both afterwards.
 */
describe('Publish readiness (e2e)', () => {
  let app: NestExpressApplication;
  let token = '';
  let chapterId = 0;
  let quizId = 0;
  const api = () => request(app.getHttpServer());
  const auth = () => ({ Authorization: `Bearer ${token}` });

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = configureApp(
      moduleRef.createNestApplication<NestExpressApplication>(),
    );
    await app.init();
    const res = await api()
      .post('/api/v1/auth/login')
      .send({
        identifier: 'super@bodhira.test',
        password: 'password',
        device: 'e2e',
      })
      .expect(200);
    token = res.body.data.token;
  });

  afterAll(async () => {
    const db = app.get<Db>(DB);
    if (quizId) await db.delete(quizzes).where(eq(quizzes.id, BigInt(quizId)));
    if (chapterId)
      await db.delete(chapters).where(eq(chapters.id, BigInt(chapterId)));
    await api().post('/api/v1/auth/logout').set(auth());
    await app.close();
  });

  it('keeps chapters and lessons as drafts until they are complete, then publishes them', async () => {
    const db = app.get<Db>(DB);
    const [subject] = await db
      .select({ id: subjects.id })
      .from(subjects)
      .limit(1);
    const ch = await api()
      .post(`/api/v1/content/subjects/${subject.id}/chapters`)
      .set(auth())
      .send({
        title: 'Readiness e2e chapter',
        description: 'Checks publishing rules.',
        is_published: true,
      })
      .expect(201);
    chapterId = ch.body.data.id;
    expect(ch.body.data.publish_blocked).toEqual([
      'Publish at least one lesson',
    ]);

    // A text lesson that is too short is saved as a draft waiting to publish.
    const short = await api()
      .post(`/api/v1/content/chapters/${chapterId}/lessons`)
      .set(auth())
      .field('title', 'Readiness lesson')
      .field('type', 'text')
      .field('content_body', 'Too short.')
      .field('is_published', '1')
      .expect(201);
    expect(short.body.data.publish_blocked).toEqual([
      'Write at least 50 words of lesson text',
    ]);
    const lessonId = short.body.data.id as number;
    let shown = await api()
      .get(`/api/v1/content/lessons/${lessonId}`)
      .set(auth())
      .expect(200);
    expect(shown.body.data.lesson.is_published).toBe(false);
    expect(shown.body.data.lesson.publish_when_ready).toBe(true);
    expect(shown.body.data.lesson.readiness).toHaveLength(1);

    // Completing it publishes the lesson, and the waiting chapter with it.
    await api()
      .patch(`/api/v1/content/lessons/${lessonId}`)
      .set(auth())
      .field('title', 'Readiness lesson')
      .field('type', 'text')
      .field('content_body', 'word '.repeat(60))
      .field('is_published', '1')
      .expect(200);
    shown = await api()
      .get(`/api/v1/content/lessons/${lessonId}`)
      .set(auth())
      .expect(200);
    expect(shown.body.data.lesson.is_published).toBe(true);
    const chapter = await api()
      .get(`/api/v1/content/chapters/${chapterId}`)
      .set(auth())
      .expect(200);
    expect(chapter.body.data.chapter.is_published).toBe(true);
    expect(chapter.body.data.chapter.readiness).toEqual([]);

    // Unpublish and publish the chapter explicitly; a chapter without a description can't be published.
    await api()
      .patch(`/api/v1/content/chapters/${chapterId}`)
      .set(auth())
      .send({ is_published: false })
      .expect(200);
    const refused = await api()
      .patch(`/api/v1/content/chapters/${chapterId}`)
      .set(auth())
      .send({ description: '', is_published: true })
      .expect(422);
    expect(refused.body.errors.is_published).toEqual(['Add a description']);
  });

  it('refuses to publish an incomplete quiz and keeps a published one complete', async () => {
    const db = app.get<Db>(DB);
    const [subject] = await db
      .select({ id: subjects.id })
      .from(subjects)
      .limit(1);
    const created = await api()
      .post('/api/v1/content/quizzes')
      .set(auth())
      .send({
        title: 'Readiness e2e quiz',
        subject_id: Number(subject.id),
        duration_min: 10,
        pass_marks: 1,
        is_published: true,
      })
      .expect(201);
    quizId = created.body.data.id;
    const settings = {
      title: 'Readiness e2e quiz',
      subject_id: Number(subject.id),
      duration_min: 10,
      pass_marks: 1,
      is_published: true,
    };
    const refused = await api()
      .patch(`/api/v1/content/quizzes/${quizId}`)
      .set(auth())
      .send(settings)
      .expect(422);
    expect(refused.body.errors.is_published).toEqual([
      'Add at least one question',
    ]);

    const q = await api()
      .post(`/api/v1/content/quizzes/${quizId}/questions`)
      .set(auth())
      .send({
        body: '2 + 2?',
        type: 'mcq',
        marks: 1,
        options: ['3', '4'],
        correct_answer: 'B',
      })
      .expect(201);
    await api()
      .patch(`/api/v1/content/quizzes/${quizId}`)
      .set(auth())
      .send(settings)
      .expect(200);
    const blocked = await api()
      .delete(`/api/v1/content/questions/${q.body.data.id}`)
      .set(auth())
      .expect(422);
    expect(blocked.body.code).toBe('quiz_incomplete');
  });
});
