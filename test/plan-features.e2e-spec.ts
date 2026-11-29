process.env.TZ = 'UTC';

import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { eq, inArray } from 'drizzle-orm';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { TokenService } from '../src/auth/token.service';
import { directSchoolId } from '../src/common/direct-school';
import { loadEnv } from '../src/config/env';
import { DB, type Db } from '../src/db/db';
import { personal_access_tokens, subscriptions, users } from '../src/db/schema';
import { sessionIdOf } from './session-id';

loadEnv();

/**
 * not in legacy (2026-11-29): individual students get what their plan includes. Basic: no AI
 * tutor and no PDF downloads (403 plan_upgrade_required); Premium: both, with no daily AI cap;
 * the free trial: both, with the cap. School students are untouched.
 * Creates its own students and subscriptions and deletes them afterwards.
 */
describe('Plan features (e2e)', () => {
  let app: NestExpressApplication;
  let db: Db;
  const tag = Math.random().toString(36).slice(2, 8);
  const t: Record<string, string> = {};
  const created: bigint[] = [];
  const http = () => request(app.getHttpServer());
  const as = (who: string) => ({ Authorization: `Bearer ${t[who]}` });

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
    const direct = await directSchoolId(db);
    const now = new Date();
    const later = new Date(Date.now() + 20 * 86_400_000);
    for (const [who, plan, status] of [
      ['basic', 'individual_basic', 'active'],
      ['premium', 'individual_premium', 'active'],
      ['trial', 'trial', 'trialing'],
    ] as const) {
      const [u] = await db
        .insert(users)
        .values({
          name: `Plan ${who} ${tag}`,
          email: `plan-${tag}-${who}@bodhira.test`,
          password: 'x',
          role: 'student',
          status: 'active',
          grade: '10',
          school_id: direct,
          created_at: now,
          updated_at: now,
        })
        .returning();
      created.push(u.id);
      await db.insert(subscriptions).values({
        subscribable_type: 'App\\Models\\User',
        subscribable_id: u.id,
        plan,
        status,
        ...(status === 'trialing'
          ? { trial_ends_at: later }
          : { current_period_end: later }),
        created_at: now,
        updated_at: now,
      });
      t[who] = await tokens.issue(u, 'e2e', ['role:student']);
    }
    const school = (await db.query.users.findFirst({
      where: eq(users.email, 'student@bodhira.test'),
    }))!;
    t.school = await tokens.issue(school, 'e2e', ['role:student']);
  });

  afterAll(async () => {
    if (db) {
      // Only the sessions this test issued (the demo student keeps its own).
      const ids = Object.values(t).map(sessionIdOf);
      await db
        .delete(personal_access_tokens)
        .where(inArray(personal_access_tokens.id, ids));
      await db
        .delete(subscriptions)
        .where(inArray(subscriptions.subscribable_id, created));
      await db.delete(users).where(inArray(users.id, created));
    }
    await app?.close();
  });

  it("reports each plan's features", async () => {
    const f = async (who: string): Promise<unknown> =>
      (await http().get('/api/v1/student/features').set(as(who)).expect(200))
        .body.data as unknown;
    expect(await f('basic')).toMatchObject({
      source: 'individual',
      plan: 'individual_basic',
      ai_tutor: false,
      pdf_downloads: false,
    });
    expect(await f('premium')).toMatchObject({
      plan: 'individual_premium',
      ai_tutor: true,
      ai_unlimited: true,
      pdf_downloads: true,
    });
    expect(await f('trial')).toMatchObject({
      plan: 'trial',
      ai_tutor: true,
      ai_unlimited: false,
      pdf_downloads: true,
    });
    expect(await f('school')).toMatchObject({
      source: 'school',
      ai_tutor: true,
      pdf_downloads: true,
    });
  });

  it('asks Basic to upgrade for the AI tutor and PDF downloads', async () => {
    const ai = await http()
      .get('/api/v1/student/ai/sessions')
      .set(as('basic'))
      .expect(403);
    expect(ai.body.code).toBe('plan_upgrade_required');
    const pdf = await http()
      .get('/api/v1/student/profile/report')
      .set(as('basic'))
      .expect(403);
    expect(pdf.body.code).toBe('plan_upgrade_required');
    // Learning itself stays open.
    await http().get('/api/v1/student/subjects').set(as('basic')).expect(200);
  });

  it('gives Premium the AI tutor without a daily cap, and the trial with one', async () => {
    await http()
      .get('/api/v1/student/ai/sessions')
      .set(as('premium'))
      .expect(200);
    const premium = (
      await http()
        .get('/api/v1/student/ai/tokens')
        .set(as('premium'))
        .expect(200)
    ).body.data;
    expect(premium).toMatchObject({ unlimited: true, limit: null });
    const trial = (
      await http().get('/api/v1/student/ai/tokens').set(as('trial')).expect(200)
    ).body.data;
    expect(typeof trial.limit).toBe('number');
    expect(trial.unlimited).toBeUndefined();
  });
});
