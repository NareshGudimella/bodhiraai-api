process.env.TZ = 'UTC';

import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { loadEnv } from '../src/config/env';

loadEnv();

/** not in legacy (2026-11-29): the panel's Video processing page. Read-only apart from login tokens. */
describe('Video processing panel (e2e)', () => {
  let app: NestExpressApplication;
  const tokens: Record<string, string> = {};
  const get = (who: string) =>
    request(app.getHttpServer())
      .get('/api/v1/super/video-processing')
      .set({ Authorization: `Bearer ${tokens[who]}` });

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = configureApp(
      moduleRef.createNestApplication<NestExpressApplication>(),
    );
    await app.init();
    for (const [who, identifier] of [
      ['super', 'super@bodhira.test'],
      ['content', 'cms@bodhira.test'],
      ['admin', 'admin@bodhira.test'],
    ]) {
      const res = await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .send({ identifier, password: 'password', device: 'e2e' })
        .expect(200);
      tokens[who] = res.body.data.token;
    }
  });

  afterAll(async () => {
    for (const who of Object.keys(tokens))
      await request(app.getHttpServer())
        .post('/api/v1/auth/logout')
        .set({ Authorization: `Bearer ${tokens[who]}` });
    await app.close();
  });

  it('shows slots, limits and the lessons waiting, to super admins and content managers', async () => {
    const { body } = await get('super').expect(200);
    expect(Object.keys(body.data)).toEqual([
      'mode',
      'queue_error',
      'workers',
      'slots',
      'limits',
      'summary',
      'jobs',
      'lessons',
    ]);
    // The tests run without REDIS_URL: no queue, lessons still listed.
    expect(body.data.mode).toBe('inline');
    expect(body.data.jobs).toEqual([]);
    expect(body.data.slots.video).toBe(
      Math.max(1, Math.floor(body.data.slots.concurrency / 2)),
    );
    expect(body.data.limits).toEqual({
      max_minutes: 180,
      max_resolution: '3840×2160',
    });
    await get('content').expect(200);
    await get('admin').expect(403);
  });
});
