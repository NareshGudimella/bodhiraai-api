process.env.TZ = 'UTC';

import { randomBytes } from 'node:crypto';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { and, eq, inArray, like } from 'drizzle-orm';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { TokenService } from '../src/auth/token.service';
import { loadEnv } from '../src/config/env';
import { DB, type Db } from '../src/db/db';
import {
  personal_access_tokens,
  site_settings,
  subscriptions,
  users,
} from '../src/db/schema';

loadEnv();

const tag = randomBytes(3).toString('hex');
const PW = 'Str0ng!pass1';
const CODE = `RF${tag}`.toUpperCase(); // codes are stored upper-cased

/** not in legacy (2026-12-05): the app link's referral code, store URL settings and the referral report. Removes its own rows. */
describe('Referrals and app links (e2e)', () => {
  let app: NestExpressApplication;
  let db: Db;
  let syllabus: number;
  let appSettings: (typeof site_settings.$inferSelect)[];
  const t: Record<string, string> = {};
  const http = () => request(app.getHttpServer());
  const as = (who: string) => ({ Authorization: `Bearer ${t[who]}` });
  const email = (k: string) => `rf-${tag}-${k}@bodhira.test`;
  const signup = (k: string, extra: object = {}) =>
    http()
      .post('/api/v1/auth/register/student')
      .send({
        name: `RF ${k}`,
        email: email(k),
        password: PW,
        password_confirmation: PW,
        syllabus_id: syllabus,
        accept: '1',
        ...extra,
      });
  const saved = async (k: string) =>
    (await db.query.users.findFirst({ where: eq(users.email, email(k)) }))!;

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
    syllabus = Number((await db.query.syllabi.findFirst())!.id);
    appSettings = await db.query.site_settings.findMany({
      where: inArray(site_settings.group, ['app', 'dnb']),
    });
    const now = new Date();
    for (const role of [
      'super_admin',
      'sales',
      'accounts',
      'admin',
      'cms_manager',
    ]) {
      const [u] = await db
        .insert(users)
        .values({
          name: `RF ${role}`,
          email: email(role),
          password: 'x',
          role,
          status: 'active',
          created_at: now,
          updated_at: now,
        })
        .returning();
      t[role] = await tokens.issue(u, 'e2e', [`role:${role}`]);
    }
  });

  afterAll(async () => {
    if (db) {
      const mine = await db
        .select({ id: users.id })
        .from(users)
        .where(like(users.email, `rf-${tag}-%`));
      const ids = mine.map((r) => r.id);
      if (ids.length) {
        await db
          .delete(personal_access_tokens)
          .where(inArray(personal_access_tokens.tokenable_id, ids));
        await db
          .delete(subscriptions)
          .where(inArray(subscriptions.subscribable_id, ids));
        await db.delete(users).where(inArray(users.id, ids));
      }
      await db
        .delete(site_settings)
        .where(inArray(site_settings.group, ['app', 'dnb']));
      if (appSettings.length)
        await db.insert(site_settings).values(appSettings);
    }
    await app?.close();
  });

  describe('sign-up', () => {
    it('saves a valid referral_code', async () => {
      await signup('one', { referral_code: CODE }).expect(201);
      expect((await saved('one')).referral_code).toBe(CODE);
      // Case doesn't matter: stored upper-cased, one code in the report.
      await signup('lower', {
        referral_code: `${CODE}lc`.toLowerCase(),
      }).expect(201);
      expect((await saved('lower')).referral_code).toBe(`${CODE}LC`);
    });

    it('works without one', async () => {
      await signup('none').expect(201);
      expect((await saved('none')).referral_code).toBeNull();
    });

    it('ignores an invalid one (no 422)', async () => {
      await signup('bad', { referral_code: 'no spaces!' }).expect(201);
      expect((await saved('bad')).referral_code).toBeNull();
      await signup('short', { referral_code: 'ab' }).expect(201);
      expect((await saved('short')).referral_code).toBeNull();
    });
  });

  describe('app store settings', () => {
    const post = (body: object, who = 'super_admin') =>
      http().post('/api/v1/cms/settings/app').set(as(who)).send(body);

    it('rejects anything but an https URL, and long ones', async () => {
      for (const v of ['nope', 'http://play.google.com/x', 'ftp://x.test/a']) {
        const res = await post({ android_url: v }).expect(422);
        expect(res.body.errors.android_url).toBeDefined();
      }
      await post({
        ios_url: `https://apps.apple.com/${'a'.repeat(250)}`,
      }).expect(422);
    });

    it('saves store URLs, and they reach the public site data', async () => {
      await post({
        android_url: 'https://play.google.com/store/apps/details?id=com.test',
        ios_url: '',
      }).expect(201);
      const res = await http().get('/api/v1/site/chrome').expect(200);
      expect(res.body.data.settings['app.android_url']).toBe(
        'https://play.google.com/store/apps/details?id=com.test',
      );
      expect(res.body.data.settings['app.ios_url'] ?? null).toBeNull();
      const links = await http().get('/api/v1/site/app-links').expect(200);
      expect(links.body.data).toEqual({
        android_url: 'https://play.google.com/store/apps/details?id=com.test',
        ios_url: null,
      });
    });
  });

  // not in legacy (2026-12-05): the D&B D-U-N-S® seal, managed by the CMS manager.
  describe('D&B seal settings', () => {
    const post = (body: object) =>
      http().post('/api/v1/cms/settings/dnb').set(as('cms_manager')).send(body);

    it('the CMS manager has the group, with the seal and QR images', async () => {
      const res = await http()
        .get('/api/v1/cms/settings')
        .set(as('cms_manager'))
        .expect(200);
      const keys = (
        res.body.data.schema.dnb.fields as { key: string; type: string }[]
      ).map((f) => `${f.key}:${f.type}`);
      expect(keys).toEqual([
        'enabled:boolean',
        'profile_url:text',
        'seal_image:image',
        'qr_image:image',
      ]);
    });

    it('takes only an https profile link, and the site gets it', async () => {
      const bad = await post({
        profile_url: 'http://dunsregistered.dnb.com/x',
      });
      expect(bad.status).toBe(422);
      expect(bad.body.errors.profile_url).toBeDefined();
      const url =
        'https://dunsregistered.dnb.com/DunsRegisteredProfileAnywhere.aspx?Key1=1&PaArea=Email';
      await post({ enabled: '1', profile_url: url }).expect(201);
      const site = await http().get('/api/v1/site/chrome').expect(200);
      expect(site.body.data.settings['dnb.profile_url']).toBe(url);
    });
  });

  describe('report', () => {
    beforeAll(async () => {
      await signup('two', { referral_code: CODE }).expect(201);
      await signup('three', { referral_code: `${CODE}x` }).expect(201);
      // one paid (active) subscription among the CODE sign-ups
      const u = await saved('two');
      await db
        .update(subscriptions)
        .set({ status: 'active' })
        .where(
          and(
            eq(subscriptions.subscribable_id, u.id),
            eq(subscriptions.subscribable_type, 'App\\Models\\User'),
          ),
        );
    });

    it.each(['super_admin', 'sales'])(
      '%s sees signups and paid per code',
      async (who) => {
        const res = await http()
          .get('/api/v1/super/referrals?per_page=100')
          .set(as(who))
          .expect(200);
        const row = res.body.data.find(
          (r: { code: string }) => r.code === CODE,
        );
        expect(row).toMatchObject({ code: CODE, signups: 2, paid: 1 });
        expect(row.last_signup_at).toEqual(expect.any(String));
        expect(res.body.meta.total).toBeGreaterThanOrEqual(2);
        const counts = res.body.data.map((r: { signups: number }) => r.signups);
        expect(counts).toEqual([...counts].sort((a, b) => b - a));
      },
    );

    it('filters by date', async () => {
      const none = await http()
        .get('/api/v1/super/referrals?from=2000-01-01&to=2000-01-02')
        .set(as('sales'))
        .expect(200);
      expect(none.body.data).toEqual([]);
      const today = new Date().toISOString().slice(0, 10);
      const res = await http()
        .get(`/api/v1/super/referrals?from=${today}&to=${today}&per_page=100`)
        .set(as('sales'))
        .expect(200);
      expect(res.body.data.some((r: { code: string }) => r.code === CODE)).toBe(
        true,
      );
      await http()
        .get('/api/v1/super/referrals?from=garbage')
        .set(as('sales'))
        .expect(422);
    });

    it('lists the accounts of a code', async () => {
      const res = await http()
        .get(`/api/v1/super/referrals/${CODE}`)
        .set(as('sales'))
        .expect(200);
      expect(res.body.data).toHaveLength(2);
      expect(
        res.body.data.map((u: { email: string }) => u.email).sort(),
      ).toEqual([email('one'), email('two')]);
      const two = res.body.data.find(
        (u: { email: string }) => u.email === email('two'),
      );
      expect(two.subscription).toMatchObject({ status: 'active' });
      await http()
        .get('/api/v1/super/referrals/bad%20code')
        .set(as('sales'))
        .expect(404);
    });

    it('is 403 for other roles and 401 without a token', async () => {
      for (const who of ['accounts', 'admin']) {
        await http().get('/api/v1/super/referrals').set(as(who)).expect(403);
        await http()
          .get(`/api/v1/super/referrals/${CODE}`)
          .set(as(who))
          .expect(403);
      }
      await http().get('/api/v1/super/referrals').expect(401);
    });
  });
});
