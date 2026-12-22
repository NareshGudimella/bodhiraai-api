process.env.TZ = 'UTC';

import { randomBytes } from 'node:crypto';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { and, eq, inArray, like, or } from 'drizzle-orm';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { TokenService } from '../src/auth/token.service';
import { loadEnv } from '../src/config/env';
import { DB, type Db } from '../src/db/db';
import {
  audit_logs,
  pages,
  personal_access_tokens,
  schools,
  subscriptions,
  users,
} from '../src/db/schema';
import type { schools as School } from '../src/db/types';

loadEnv();

const tag = randomBytes(3).toString('hex');
const digits = String(parseInt(tag, 16)).padStart(8, '0').slice(-8);
const PASSWORD = 'Str0ng!pass1';

/**
 * not in legacy (docs/roles-contract.md): staff roles (sales, accounts, seo,
 * content_manager), institutions with branches, branch managers, Bodhira Direct
 * students added by staff. Creates its own schools and users, removes them after.
 */
describe('Roles, institutions and branches (e2e)', () => {
  let app: NestExpressApplication;
  let db: Db;
  let tokens: TokenService;
  const createdSchools: bigint[] = [];
  const t: Record<string, string> = {};
  const http = () => request(app.getHttpServer());
  const as = (who: string) => ({ Authorization: `Bearer ${t[who]}` });
  const get = (who: string, path: string) =>
    http().get(`/api/v1${path}`).set(as(who));
  const post = (who: string, path: string, body: object = {}) =>
    http().post(`/api/v1${path}`).set(as(who)).send(body);
  const patch = (who: string, path: string, body: object = {}) =>
    http().patch(`/api/v1${path}`).set(as(who)).send(body);
  const del = (who: string, path: string) =>
    http().delete(`/api/v1${path}`).set(as(who));
  const email = (k: string) => `rl-${tag}-${k}@bodhira.test`;
  const now = new Date();
  const stamps = { created_at: now, updated_at: now };
  let phoneSeq = 0;
  const phone = () =>
    `9${digits.slice(0, 6)}${String(phoneSeq++).padStart(3, '0')}`;

  async function mkUser(
    who: string,
    role: string,
    schoolId: bigint | null = null,
  ) {
    const [user] = await db
      .insert(users)
      .values({
        name: `RL ${who}`,
        email: email(who),
        password: 'x',
        role,
        school_id: schoolId,
        status: 'active',
        ...stamps,
      })
      .returning();
    t[who] = await tokens.issue(user, 'e2e', [`role:${role}`]);
    return user;
  }

  async function mkSchool(
    name: string,
    extra: Partial<typeof schools.$inferInsert> = {},
  ) {
    const [s] = await db
      .insert(schools)
      .values({
        name: `${name} ${tag}`,
        slug: `rl-${name.toLowerCase()}-${tag}`,
        code: `RL${name.slice(0, 2).toUpperCase()}${tag.toUpperCase()}`,
        ...extra,
        ...stamps,
      })
      .returning();
    createdSchools.push(s.id);
    return s;
  }

  const idOf = (b: { data: { id: number } }) => b.data.id;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = configureApp(
      moduleRef.createNestApplication<NestExpressApplication>(),
    );
    await app.init();
    db = app.get<Db>(DB);
    tokens = app.get(TokenService);
    for (const [who, role] of [
      ['super', 'super_admin'],
      ['sales', 'sales'],
      ['sales2', 'sales'],
      ['accounts', 'accounts'],
      ['seo', 'seo'],
      ['cm', 'content_manager'],
      ['cmsm', 'cms_manager'],
    ] as const)
      await mkUser(who, role);
  });

  afterAll(async () => {
    if (db) {
      const mine = await db
        .select({ id: users.id })
        .from(users)
        .where(
          or(
            like(users.email, `rl-${tag}-%`),
            createdSchools.length
              ? inArray(users.school_id, createdSchools)
              : undefined,
          ),
        );
      const ids = mine.map((r) => r.id);
      if (ids.length) {
        await db
          .delete(personal_access_tokens)
          .where(inArray(personal_access_tokens.tokenable_id, ids));
        await db
          .delete(subscriptions)
          .where(inArray(subscriptions.subscribable_id, ids));
        await db.delete(audit_logs).where(inArray(audit_logs.user_id, ids));
        await db.delete(users).where(inArray(users.id, ids));
      }
      if (createdSchools.length)
        await db.delete(schools).where(inArray(schools.id, createdSchools));
      await db.delete(pages).where(like(pages.slug, `rl-${tag}-%`));
    }
    await app?.close();
  });

  describe('staff accounts (/super/staff)', () => {
    let staffId: number;

    it('is for the super admin only', async () => {
      for (const who of ['sales', 'accounts', 'seo', 'cm'])
        await get(who, '/super/staff').expect(403);
      await get('super', '/super/staff').expect(200);
    });

    it('creates staff, validates, and the account can sign in', async () => {
      const weak = await post('super', '/super/staff', {
        name: 'Weak',
        email: email('weak'),
        role: 'sales',
        password: 'abc',
      }).expect(422);
      expect(weak.body.errors.password).toBeDefined();
      await post('super', '/super/staff', {
        name: 'Nope',
        email: email('nope'),
        role: 'admin',
        password: PASSWORD,
      }).expect(422);
      const res = await post('super', '/super/staff', {
        name: 'New Seller',
        email: email('newsales'),
        role: 'sales',
        password: PASSWORD,
      }).expect(201);
      staffId = idOf(res.body);
      expect(res.body.data).toMatchObject({
        role: 'sales',
        role_label: 'Sales',
        status: 'active',
      });
      await post('super', '/super/staff', {
        name: 'Dup',
        email: email('newsales'),
        role: 'sales',
        password: PASSWORD,
      }).expect(422);
      const login = await http()
        .post('/api/v1/auth/login')
        .send({
          identifier: email('newsales'),
          password: PASSWORD,
          device: 'e2e',
        })
        .expect(200);
      t.newsales = login.body.data.token;
      // not in legacy (2026-12-06): a password the Super Admin set must be changed first.
      expect(login.body.data.user.must_change_password).toBe(true);
      const blocked = await get('newsales', '/super/schools').expect(403);
      expect(blocked.body.code).toBe('password_change_required');
      await db
        .update(users)
        .set({ must_change_password: false })
        .where(eq(users.id, BigInt(staffId)));
      await get('newsales', '/super/schools').expect(200);
    });

    it('updates the role (signing the account out), toggles, and audits each change', async () => {
      await patch('super', `/super/staff/${staffId}`, {
        name: 'New Seller',
        email: email('newsales'),
        role: 'accounts',
      }).expect(200);
      await get('newsales', '/super/schools').expect(401);
      const login = await http()
        .post('/api/v1/auth/login')
        .send({
          identifier: email('newsales'),
          password: PASSWORD,
          device: 'e2e',
        })
        .expect(200);
      t.newsales = login.body.data.token;
      await get('newsales', '/super/revenue').expect(200);

      const off = await post('super', `/super/staff/${staffId}/toggle`).expect(
        200,
      );
      expect(off.body.data.status).toBe('inactive');
      await get('newsales', '/super/revenue').expect(401);
      await http()
        .post('/api/v1/auth/login')
        .send({
          identifier: email('newsales'),
          password: PASSWORD,
          device: 'e2e',
        })
        .expect(403);

      // A regular (non staff) user is not found here.
      const other = await db.query.users.findFirst({
        where: eq(users.email, email('super')),
      });
      await patch('super', `/super/staff/${other!.id}`, {}).expect(404);

      const logs = await db
        .select()
        .from(audit_logs)
        .where(
          and(
            eq(
              audit_logs.user_id,
              (await db.query.users.findFirst({
                where: eq(users.email, email('super')),
              }))!.id,
            ),
            eq(audit_logs.subject_id, BigInt(staffId)),
          ),
        );
      expect(logs.map((l) => l.action).sort()).toEqual([
        'staff.created',
        'staff.toggled',
        'staff.updated',
        'user.password_set', // not in legacy (2026-12-06)
      ]);
      expect(logs.map((l) => l.changes).join('')).not.toContain(PASSWORD);
    });

    it('lists staff only, filtered by role', async () => {
      const res = await get('super', '/super/staff?role=sales').expect(200);
      expect(
        res.body.data.every((s: { role: string }) => s.role === 'sales'),
      ).toBe(true);
      const all = await get('super', '/super/staff?per_page=100').expect(200);
      expect(
        all.body.data.some((s: { role: string }) => s.role === 'super_admin'),
      ).toBe(false);
    });
  });

  describe('sales and accounts: institutions', () => {
    let own: number;
    let foreign: number;

    it('sales creates an institution (created_by set; plan, expiry, caps and max_branches ignored)', async () => {
      const res = await post('sales', '/super/schools', {
        name: `Sales School ${tag}`,
        plan: 'enterprise',
        plan_expires_at: '2099-01-01',
        max_branches: 9,
        max_teachers: 999,
        city: 'Pune',
      }).expect(201);
      own = idOf(res.body);
      createdSchools.push(BigInt(own));
      const row = await db.query.schools.findFirst({
        where: eq(schools.id, BigInt(own)),
      });
      const sales = await db.query.users.findFirst({
        where: eq(users.email, email('sales')),
      });
      expect(row).toMatchObject({
        plan: 'free',
        plan_expires_at: null,
        max_branches: 1,
        max_teachers: 10,
        created_by: sales!.id,
      });
      const f = await mkSchool('Foreign');
      foreign = Number(f.id);
    });

    it('sales sees and edits only its own; others answer 404', async () => {
      const list = await get('sales', '/super/schools?per_page=100').expect(
        200,
      );
      const ids = list.body.data.map((s: { id: number }) => s.id);
      expect(ids).toContain(own);
      expect(ids).not.toContain(foreign);
      expect(list.body.data[0]).not.toHaveProperty('plan');
      expect(list.body.data[0]).not.toHaveProperty('max_branches');
      expect(list.body.data[0]).not.toHaveProperty('max_students');
      expect(list.body.data[0]).toHaveProperty('students_count');

      const detail = await get('sales', `/super/schools/${own}`).expect(200);
      expect(detail.body.data.school).not.toHaveProperty('plan');
      expect(detail.body.data.school).not.toHaveProperty('max_branches');
      expect(detail.body.data.stats).not.toHaveProperty('mrr');

      await get('sales', `/super/schools/${foreign}`).expect(404);
      await get('sales2', `/super/schools/${own}`).expect(404);
      await patch('sales', `/super/schools/${foreign}`, { name: 'x' }).expect(
        404,
      );
      await get('sales', `/super/schools/${foreign}/admins`).expect(404);
      await get('sales', `/super/schools/${foreign}/branches`).expect(404);
      await post('sales', `/super/schools/${foreign}/toggle`).expect(403);

      await patch('sales', `/super/schools/${own}`, {
        name: `Sales School ${tag}`,
        city: 'Mumbai',
        plan: 'pro',
        max_branches: 4,
      }).expect(200);
      const row = await db.query.schools.findFirst({
        where: eq(schools.id, BigInt(own)),
      });
      expect(row).toMatchObject({
        city: 'Mumbai',
        plan: 'free',
        max_branches: 1,
      });
    });

    it('sales manages institution admins of its own institution', async () => {
      await post('sales', `/super/schools/${own}/admins`, {
        name: 'Inst Admin',
        email: email('owned-admin'),
        password: PASSWORD,
      }).expect(201);
      await post('sales', `/super/schools/${foreign}/admins`, {
        name: 'Inst Admin',
        email: email('foreign-admin'),
        password: PASSWORD,
      }).expect(404);
    });

    it('sales has no billing, revenue, plans, grants or catalogue; leads yes', async () => {
      await get('sales', '/super/billing').expect(403);
      await get('sales', '/super/revenue').expect(403);
      await get('sales', '/super/plans').expect(403);
      await get('sales', '/super/syllabi').expect(403);
      await get('sales', '/super/subscriptions').expect(403);
      await get('sales', '/super/invoices').expect(403);
      await post('sales', `/super/billing/schools/${own}/grant`, {
        plan: 'pro',
        days: 30,
        amount_paise: 0,
      }).expect(403);
      await get('sales', '/super/enquiries').expect(200);
      await get('sales', '/cms/demos').expect(200);
      await get('sales', '/cms/contacts').expect(200);
      await get('sales', '/cms/subscribers').expect(200);
      await get('sales', '/cms/pages').expect(403);
      await get('sales', '/super/staff').expect(403);
      await get('sales', '/super/integrations').expect(403);
    });

    it('accounts sees every institution and edits plan, expiry, caps and max_branches', async () => {
      const list = await get('accounts', '/super/schools?per_page=100').expect(
        200,
      );
      const ids = list.body.data.map((s: { id: number }) => s.id);
      expect(ids).toEqual(expect.arrayContaining([own, foreign]));
      const detail = await get('accounts', `/super/schools/${foreign}`).expect(
        200,
      );
      expect(detail.body.data.school.max_branches).toBe(1);

      await patch('accounts', `/super/schools/${foreign}`, {
        name: `Foreign ${tag}`,
        plan: 'pro',
        max_branches: 3,
      }).expect(200);
      expect(
        await db.query.schools.findFirst({
          where: eq(schools.id, BigInt(foreign)),
        }),
      ).toMatchObject({ plan: 'pro', max_branches: 3 });

      await post('accounts', `/super/billing/schools/${foreign}/grant`, {
        plan: 'starter',
        days: 30,
        amount_paise: 100,
        max_branches: 4,
      }).expect(201);
      expect(
        await db.query.schools.findFirst({
          where: eq(schools.id, BigInt(foreign)),
        }),
      ).toMatchObject({ plan: 'starter', max_branches: 4 });

      await get('accounts', '/super/billing').expect(200);
      await get('accounts', '/super/revenue').expect(200);
      await get('accounts', '/super/plans').expect(200);
      await post('accounts', `/super/schools/${foreign}/toggle`).expect(200);
      await post('accounts', `/super/schools/${foreign}/toggle`).expect(200);
      await post('accounts', '/super/schools', { name: `Acc School ${tag}` })
        .expect(201)
        .then((r) => createdSchools.push(BigInt(idOf(r.body))));
    });

    it('accounts has the platform subscription and invoice lists; leads are read only', async () => {
      const subs = await get(
        'accounts',
        '/super/subscriptions?per_page=5',
      ).expect(200);
      expect(Array.isArray(subs.body.data)).toBe(true);
      expect(subs.body.meta).toBeDefined();
      // not in legacy: meta.summary covers every status, whatever the page or status filter
      const sum = subs.body.meta.summary;
      expect(sum).toEqual({
        by_status: expect.any(Object),
        trials_ending_7d: expect.any(Number),
        trials_over: expect.any(Number),
        renewing_7d: expect.any(Number),
        period_ended: expect.any(Number),
      });
      const all = await get('accounts', '/super/subscriptions?per_page=1');
      expect(
        Object.values(sum.by_status as Record<string, number>).reduce(
          (a, b) => a + b,
          0,
        ),
      ).toBe(all.body.meta.total);
      const inv = await get(
        'accounts',
        '/super/invoices?per_page=5&status=paid',
      ).expect(200);
      const paid = await get('accounts', '/super/invoices?per_page=100');
      const byStatus = inv.body.meta.summary.by_status as Record<
        string,
        { count: number; total_paise: number }
      >;
      expect(Object.values(byStatus).reduce((a, b) => a + b.count, 0)).toBe(
        paid.body.meta.total,
      );
      if (paid.body.meta.last_page === 1)
        expect(byStatus.paid?.total_paise ?? 0).toBe(
          (paid.body.data as { status: string; total_paise: number }[])
            .filter((r) => r.status === 'paid')
            .reduce((a, r) => a + r.total_paise, 0),
        );
      await get('accounts', '/cms/demos').expect(200);
      await get('accounts', '/cms/contacts/export').expect(200);
      await patch('accounts', '/cms/demos/1', { status: 'contacted' }).expect(
        403,
      );
      await del('accounts', '/cms/demos/1').expect(403);
      await patch('accounts', '/super/enquiries/1', {
        status: 'contacted',
      }).expect(403);
      await get('accounts', '/super/syllabi').expect(403);
      await get('accounts', '/cms/pages').expect(403);
      await get('accounts', '/super/integrations').expect(403);
    });

    it('accounts reads and writes only the company and billing settings groups', async () => {
      const res = await get('accounts', '/cms/settings').expect(200);
      expect(Object.keys(res.body.data.schema).sort()).toEqual([
        'billing',
        'company',
      ]);
      await post('accounts', '/cms/settings/billing', {
        email: `bill-${tag}@bodhira.test`,
      }).expect(201);
      await post('accounts', '/cms/settings/seo', {}).expect(403);
      await post('accounts', '/cms/settings/general', {}).expect(403);
    });
  });

  describe('seo', () => {
    it('edits website content and the seo group, sees the overview; no menus, leads or other settings', async () => {
      const created = await post('seo', '/cms/pages', {
        name: `SEO Page ${tag}`,
        slug: `rl-${tag}-seo`,
        status: 'draft',
        meta_title: 'x'.repeat(70),
      }).expect(201);
      expect(created.body.data.slug).toBe(`rl-${tag}-seo`);
      // content fields are editable, not only the SEO ones
      await patch('seo', `/cms/pages/rl-${tag}-seo`, {
        name: `SEO Page Renamed ${tag}`,
        slug: `rl-${tag}-seo`,
        status: 'published',
        meta_title: 'x'.repeat(70),
        noindex: true,
      }).expect(200);
      const row = await db.query.pages.findFirst({
        where: eq(pages.slug, `rl-${tag}-seo`),
      });
      expect(row).toMatchObject({
        name: `SEO Page Renamed ${tag}`,
        status: 'published',
        noindex: true,
      });

      const overview = await get('seo', '/cms/seo/overview').expect(200);
      const item = overview.body.data.items.find(
        (i: { slug: string }) => i.slug === `rl-${tag}-seo`,
      );
      expect(item.type).toBe('page');
      expect(item.issues).toEqual(
        expect.arrayContaining([
          'meta_title_too_long',
          'missing_meta_description',
          'missing_og_image',
          'noindex',
        ]),
      );
      expect(overview.body.data.counts.with_issues).toBeGreaterThan(0);
      expect(overview.body.data.counts).toHaveProperty('by_issue');

      await get('seo', '/cms').expect(200);
      await get('seo', '/cms/pages').expect(200);
      await get('seo', '/cms/posts').expect(200);
      await get('seo', '/cms/services').expect(200);
      await get('seo', '/cms/categories').expect(200);
      await get('seo', '/cms/media').expect(200);
      await get('seo', '/cms/images').expect(200);

      const settings = await get('seo', '/cms/settings').expect(200);
      expect(Object.keys(settings.body.data.schema)).toEqual(['seo']);
      await post('seo', '/cms/settings/seo', {
        title_suffix: '| Bodhira',
      }).expect(201);
      await post('seo', '/cms/settings/general', {}).expect(403);
      await post('seo', '/cms/settings/company', {}).expect(403);

      await get('seo', '/cms/menus').expect(403);
      await get('seo', '/cms/demos').expect(403);
      await get('seo', '/cms/contacts').expect(403);
      await get('seo', '/content').expect(403);
      await get('seo', '/super/schools').expect(403);
      await get('seo', '/super/billing').expect(403);
      await get('seo', '/super/staff').expect(403);
    });

    it('is shown to the CMS manager too, read only', async () => {
      await get('cmsm', '/cms/seo/overview').expect(200);
      await get('cm', '/cms/seo/overview').expect(403);
      await get('sales', '/cms/seo/overview').expect(403);
    });
  });

  describe('content_manager', () => {
    // 2026-11-29: courses only; the website moved to the CMS Manager.
    it('has the course content only', async () => {
      await get('cm', '/content').expect(200);
      await get('cm', '/super/syllabi').expect(200);
      for (const p of [
        '/cms',
        '/cms/pages',
        '/cms/menus',
        '/cms/services',
        '/cms/images',
        '/cms/settings',
      ])
        await get('cm', p).expect(403);
    });
  });

  describe('cms_manager', () => {
    it('has the website studio, without leads, courses or company and billing settings', async () => {
      await get('cmsm', '/cms').expect(200);
      await get('cmsm', '/cms/pages').expect(200);
      await get('cmsm', '/cms/menus').expect(200);
      await get('cmsm', '/cms/services').expect(200);
      await get('cmsm', '/cms/images').expect(200);
      await get('cmsm', '/content').expect(403);
      await get('cmsm', '/super/syllabi').expect(403);

      const res = await get('cmsm', '/cms/settings').expect(200);
      const groups = Object.keys(res.body.data.schema);
      expect(groups).toContain('general');
      expect(groups).toContain('seo');
      expect(groups).not.toContain('company');
      expect(groups).not.toContain('billing');
      await post('cmsm', '/cms/settings/company', {}).expect(403);
      await post('cmsm', '/cms/settings/billing', {}).expect(403);

      for (const p of [
        '/cms/demos',
        '/cms/contacts',
        '/cms/subscribers',
        '/super/enquiries',
        '/super/plans',
        '/super/schools',
        '/super/billing',
        '/super/staff',
      ])
        await get('cmsm', p).expect(403);
    });
  });

  describe('branches and branch managers', () => {
    let school: School;
    let foreign: School;
    let b1: number;
    let b2: number;
    let b2Student: number;
    let b2Class: number;
    let b1Student: number;
    let bmUser: number;

    beforeAll(async () => {
      school = await mkSchool('Multi', { max_branches: 2 });
      await mkUser('inst', 'admin', school.id);
      foreign = await mkSchool('Other');
      await mkUser('foreignAdmin', 'admin', foreign.id);
    });

    // not in legacy (2026-12-22): the institution admin creates branches; the Super Admin
    // can't, but still edits, switches off, deletes them and sets the limit.
    it('enforces max_branches for the institution admin (422 above) and not for Direct', async () => {
      const sb = `/super/schools/${school.id}/branches`;
      const refused = await post('super', sb, { name: 'North' }).expect(403);
      expect(refused.body.code).toBe('institution_only');
      const first = await post('inst', '/admin/branches', {
        name: 'North',
        code: 'N',
      }).expect(201);
      b1 = idOf(first.body);
      const second = await post('inst', '/admin/branches', {
        name: 'South',
      }).expect(201);
      b2 = idOf(second.body);
      const third = await post('inst', '/admin/branches', {
        name: 'East',
      }).expect(422);
      expect(third.body.errors.name[0]).toMatch(/Branch limit reached \(2\)/);
      await post('inst', '/admin/branches', { name: 'north' }).expect(422); // duplicate (citext)

      const list = await get('inst', '/admin/branches').expect(200);
      expect(list.body.data.max_branches).toBe(2);
      expect(list.body.data.branches).toHaveLength(2);
      // not in legacy (2026-11-29): role counts, managers and the unplaced people and classes.
      expect(list.body.data.branches[0]).toMatchObject({
        students_count: 0,
        teachers_count: 0,
        parents_count: 0,
        managers: [],
      });
      expect(Object.keys(list.body.data.unassigned)).toEqual([
        'users',
        'classes',
      ]);

      // Accounts raises the cap, which allows the admin one more.
      await patch('accounts', `/super/schools/${school.id}`, {
        name: school.name,
        max_branches: 3,
      }).expect(200);
      await post('accounts', `/super/schools/${school.id}/branches`, {
        name: 'East',
      }).expect(403);
      const east = await post('inst', '/admin/branches', {
        name: 'East',
      }).expect(201);
      await get('sales', `/super/schools/${school.id}/branches`).expect(404); // not created by sales
      await post('inst', `/admin/branches/${idOf(east.body)}/toggle`).expect(
        200,
      );
      await del('inst', `/admin/branches/${idOf(east.body)}`).expect(403);
      await del(
        'super',
        `/super/schools/${school.id}/branches/${idOf(east.body)}`,
      ).expect(200);

      const direct = await db.query.schools.findFirst({
        where: eq(schools.is_direct, true),
      });
      await mkUser('directAdmin', 'admin', direct!.id);
      const res = await post('directAdmin', '/admin/branches', {
        name: 'Nope',
      }).expect(422);
      expect(res.body.code).toBe('direct_school');
      await get('foreignAdmin', `/admin/branches/${b1}`).expect(404);
    });

    it('creates users with a branch; a branch must belong to the institution', async () => {
      const s1 = await post('inst', '/admin/users', {
        name: 'B1 Student',
        role: 'student',
        grade: '7',
        password: PASSWORD,
        branch_id: b1,
      }).expect(201);
      b1Student = idOf(s1.body);
      const s2 = await post('inst', '/admin/users', {
        name: 'B2 Student',
        role: 'student',
        grade: '7',
        password: PASSWORD,
        branch_id: b2,
      }).expect(201);
      b2Student = idOf(s2.body);
      await post('inst', '/admin/users', {
        name: 'T Across',
        role: 'teacher',
        password: PASSWORD,
        email: email('teacher-any'),
      }).expect(201); // a teacher may have no branch
      const otherBranch = await post(
        'super',
        `/super/schools/${foreign.id}/branches`,
        { name: 'Elsewhere' },
      ).expect(201);
      const bad = await post('inst', '/admin/users', {
        name: 'Bad',
        role: 'student',
        password: PASSWORD,
        branch_id: idOf(otherBranch.body),
      }).expect(422);
      expect(bad.body.errors.branch_id).toBeDefined();
    });

    it('a branch manager needs a branch, can sign in and sees it on /auth/me', async () => {
      const noBranch = await post('inst', '/admin/users', {
        name: 'BM',
        role: 'branch_manager',
        email: email('bm'),
        password: PASSWORD,
      }).expect(422);
      expect(noBranch.body.errors.branch_id).toBeDefined();
      const res = await post('inst', '/admin/users', {
        name: 'BM One',
        role: 'branch_manager',
        email: email('bm'),
        password: PASSWORD,
        branch_id: b1,
      }).expect(201);
      bmUser = idOf(res.body);
      const login = await http()
        .post('/api/v1/auth/login')
        .send({ identifier: email('bm'), password: PASSWORD, device: 'e2e' })
        .expect(200);
      t.bm = login.body.data.token;
      expect(login.body.data.user).toMatchObject({
        role: 'branch_manager',
        role_label: 'Branch Manager',
        branch_id: b1,
      });
      const me = await get('bm', '/auth/me').expect(200);
      expect(me.body.data.branch).toMatchObject({ id: b1, name: 'North' });
      expect(me.body.data.school.max_branches).toBe(3);
      // an institution admin can't be created through this path, and a BM can't create BMs
      await post('bm', '/admin/users', {
        name: 'BM2',
        role: 'branch_manager',
        branch_id: b1,
        password: PASSWORD,
        email: email('bm2'),
      }).expect(422);
    });

    it('isolates a branch manager to its branch (users, classes, links, analytics)', async () => {
      const mine = await get('bm', '/admin/users?per_page=100').expect(200);
      const ids = mine.body.data.map((u: { id: number }) => u.id);
      expect(ids).toContain(b1Student);
      expect(ids).not.toContain(b2Student);
      expect(ids).not.toContain(bmUser); // branch managers aren't managed by one
      expect(
        mine.body.data.every((u: { branch_id: number }) => u.branch_id === b1),
      ).toBe(true);
      expect(mine.body.data[0].branch).toMatchObject({ id: b1, name: 'North' });

      await get('bm', `/admin/users/${b2Student}`).expect(403);
      await patch('bm', `/admin/users/${b2Student}`, {
        name: 'x',
        role: 'student',
      }).expect(403);
      await post('bm', `/admin/users/${b2Student}/toggle`).expect(403);
      await get('bm', `/admin/users/${b1Student}`).expect(200);

      // a user it creates is always in its own branch, whatever branch_id is sent
      const made = await post('bm', '/admin/users', {
        name: 'BM Made',
        role: 'student',
        grade: '8',
        password: PASSWORD,
        branch_id: b2,
      }).expect(201);
      expect(
        (await db.query.users.findFirst({
          where: eq(users.id, BigInt(idOf(made.body))),
        }))!.branch_id,
      ).toBe(BigInt(b1));
      await post('bm', '/admin/users', {
        name: 'Adm',
        role: 'admin',
        password: PASSWORD,
      }).expect(422);

      // classes
      const c2 = await post('inst', '/admin/classes', {
        grade: '7',
        section: 'B',
        branch_id: b2,
      }).expect(201);
      b2Class = idOf(c2.body);
      const c1 = await post('bm', '/admin/classes', {
        grade: '7',
        section: 'A',
      }).expect(201);
      expect(c1.body.data.branch_id).toBe(b1);
      const classes = await get('bm', '/admin/classes').expect(200);
      expect(classes.body.data.map((c: { id: number }) => c.id)).toEqual([
        c1.body.data.id,
      ]);
      expect(classes.body.data[0].branch).toMatchObject({ id: b1 });
      await get('bm', `/admin/classes/${b2Class}`).expect(403);

      // Uniqueness: the same class may exist once per branch, and once with no branch
      // (classes_unique is NULLS NOT DISTINCT).
      await post('inst', '/admin/classes', { grade: '9', section: 'Z' }).expect(
        201,
      );
      const dup = await post('inst', '/admin/classes', {
        grade: '9',
        section: 'Z',
      });
      expect(dup.status).toBe(422);
      expect(dup.body.errors.section).toEqual(['This class already exists.']);
      await post('inst', '/admin/classes', {
        grade: '9',
        section: 'Z',
        branch_id: b2,
      }).expect(201);
      await post('bm', `/admin/classes/${b2Class}/students`, {
        student_id: b2Student,
      }).expect(403);
      await post('bm', `/admin/classes/${c1.body.data.id}/students`, {
        student_id: b2Student,
      }).expect(422);
      await post('bm', `/admin/classes/${c1.body.data.id}/students`, {
        student_id: b1Student,
      }).expect(200);
      const admin = await get('inst', '/admin/classes').expect(200);
      expect(admin.body.data.length).toBeGreaterThanOrEqual(2);

      // parent links
      const parent1 = await post('bm', '/admin/users', {
        name: 'P1',
        role: 'parent',
        password: PASSWORD,
      }).expect(201);
      const parent2 = await post('inst', '/admin/users', {
        name: 'P2',
        role: 'parent',
        password: PASSWORD,
        branch_id: b2,
      }).expect(201);
      await post('bm', `/admin/users/${idOf(parent1.body)}/links`, {
        student_id: b1Student,
      }).expect(200);
      await post('bm', `/admin/users/${idOf(parent1.body)}/links`, {
        student_id: b2Student,
      }).expect(404);
      await get('bm', `/admin/users/${idOf(parent2.body)}/links`).expect(403);
      const links = await get('bm', `/admin/users/${b1Student}/links`).expect(
        200,
      );
      expect(links.body.data.links).toHaveLength(1);

      // analytics and home are scoped (not erroring), options exclude other branches
      const an = await get('bm', '/admin/analytics').expect(200);
      expect(an.body.data.classes).toHaveLength(1);
      const home = await get('bm', '/admin/home').expect(200);
      expect(home.body.data.stats.classes).toBe(1);
      const opts = await get(
        'bm',
        `/admin/classes/${c1.body.data.id}/options`,
      ).expect(200);
      expect(
        opts.body.data.available_students.map((s: { id: number }) => s.id),
      ).not.toContain(b2Student);
    });

    it('excludes a branch manager from billing, branches, syllabi, the institution and the platform', async () => {
      for (const p of [
        '/admin/branches',
        '/admin/billing',
        '/admin/syllabi',
        '/super/schools',
        '/cms',
        '/content',
      ])
        await get('bm', p).expect(403);
      await post('bm', '/admin/billing/checkout', { plan: 'free' }).expect(403);
      await get('bm', '/admin/subjects').expect(200);
    });

    it('keeps deleting a branch safe while it has users', async () => {
      await del('inst', `/admin/branches/${b1}`).expect(403);
      const res = await del(
        'super',
        `/super/schools/${school.id}/branches/${b1}`,
      ).expect(422);
      expect(res.body.errors.branch).toBeDefined();
    });
  });

  describe('individual (Bodhira Direct) students', () => {
    let directId: bigint;

    beforeAll(async () => {
      directId = (await db.query.schools.findFirst({
        where: eq(schools.is_direct, true),
      }))!.id;
    });

    it('super admin, sales and accounts add Direct students with the self sign-up trial', async () => {
      for (const who of ['super', 'sales', 'accounts']) {
        const res = await post(who, '/super/direct-students', {
          name: `Direct ${who}`,
          email: email(`direct-${who}`),
          phone: phone(),
          grade: '9',
          password: PASSWORD,
        }).expect(201);
        const u = await db.query.users.findFirst({
          where: eq(users.id, BigInt(idOf(res.body))),
        });
        expect(u).toMatchObject({
          role: 'student',
          school_id: directId,
          status: 'active',
        });
        expect(res.body.data.subscription).toMatchObject({
          plan: 'trial',
          status: 'trialing',
        });
        const days =
          (new Date(res.body.data.subscription.trial_ends_at).getTime() -
            Date.now()) /
          86_400_000;
        expect(days).toBeGreaterThan(6);
        expect(days).toBeLessThan(8);
      }
      const list = await get(
        'sales',
        '/super/direct-students?per_page=100',
      ).expect(200);
      const mine = list.body.data.find(
        (s: { email: string }) => s.email === email('direct-sales'),
      );
      expect(mine.subscription.status).toBe('trialing');
      // not in legacy (2026-11-29): per-student detail and the latest-subscription filter
      expect(mine).toEqual(
        expect.objectContaining({
          parents_count: 0,
          lessons_completed: 0,
          quiz_attempts: 0,
          quiz_avg: null,
          ai_messages: 0,
        }),
      );
      expect(mine).toHaveProperty('syllabus');
      const trialing = await get(
        'sales',
        '/super/direct-students?sub=trialing&per_page=100',
      ).expect(200);
      expect(
        trialing.body.data.some(
          (s: { email: string }) => s.email === email('direct-sales'),
        ),
      ).toBe(true);
      const none = await get(
        'sales',
        '/super/direct-students?sub=none&per_page=100',
      ).expect(200);
      expect(
        none.body.data.some(
          (s: { email: string }) => s.email === email('direct-sales'),
        ),
      ).toBe(false);
    });

    // not in legacy (2026-11-29): one individual student's page.
    it('shows one individual student, with invoices only for those who see money', async () => {
      const list = await get(
        'super',
        '/super/direct-students?per_page=100',
      ).expect(200);
      const mine = list.body.data.find(
        (s: { email: string }) => s.email === email('direct-sales'),
      );
      const bySuper = await get(
        'super',
        `/super/direct-students/${mine.id}`,
      ).expect(200);
      expect(bySuper.body.data).toMatchObject({
        id: mine.id,
        name: mine.name,
        subscription: { status: 'trialing' },
      });
      expect(bySuper.body.data.subscriptions.length).toBeGreaterThan(0);
      expect(bySuper.body.data).toHaveProperty('invoices');
      expect(Object.keys(bySuper.body.data.insights)).toContain('activity_30d');
      // By public id too; sales sees no invoices; a school's student or a teacher 404s.
      const bySales = await get(
        'sales',
        `/super/direct-students/${mine.public_id}`,
      ).expect(200);
      expect(bySales.body.data).not.toHaveProperty('invoices');
      await get('accounts', `/super/direct-students/${mine.id}`).expect(200);
      const schoolStudent = await db.query.users.findFirst({
        where: eq(users.email, 'student@bodhira.test'),
      });
      await get('super', `/super/direct-students/${schoolStudent!.id}`).expect(
        404,
      );
    });

    it('fixes the gap: a student added through /admin/users by the super admin gets a subscription', async () => {
      const res = await post('super', '/admin/users', {
        name: 'Admin-made Direct',
        role: 'student',
        grade: '6',
        password: PASSWORD,
        email: email('direct-admin'),
      }).expect(201);
      const sub = await db.query.subscriptions.findFirst({
        where: eq(subscriptions.subscribable_id, BigInt(idOf(res.body))),
      });
      expect(sub).toMatchObject({ plan: 'trial', status: 'trialing' });
    });

    it('is refused for other roles and validates', async () => {
      for (const who of ['seo', 'cm', 'inst', 'bm'])
        await post(who, '/super/direct-students', {
          name: 'x',
          password: PASSWORD,
        }).expect(403);
      await post('sales', '/super/direct-students', {
        name: 'x',
        password: 'weak',
      }).expect(422);
      await get('sales', '/admin/users').expect(403);
    });

    it('lets them link a parent to a Direct student; the parent moves into Direct', async () => {
      const student = await db.query.users.findFirst({
        where: eq(users.email, email('direct-sales')),
      });
      const [parent] = await db
        .insert(users)
        .values({
          name: 'Free Parent',
          email: email('freeparent'),
          password: 'x',
          role: 'parent',
          school_id: null,
          status: 'active',
          ...stamps,
        })
        .returning();
      for (const who of ['sales', 'accounts', 'super']) {
        await post(who, `/admin/users/${parent.id}/links`, {
          student_id: Number(student!.id),
          relation: 'mother',
        }).expect(200);
        await del(who, `/admin/users/${parent.id}/links/${student!.id}`).expect(
          200,
        );
      }
      await post('sales', `/admin/users/${parent.id}/links`, {
        student_id: Number(student!.id),
      }).expect(200);
      expect(
        (await db.query.users.findFirst({ where: eq(users.id, parent.id) }))!
          .school_id,
      ).toBe(directId);
      const links = await get(
        'accounts',
        `/admin/users/${student!.id}/links`,
      ).expect(200);
      expect(links.body.data.links).toHaveLength(1);

      // a school student or a school's parent can't be reached
      const school = await mkSchool('LinkSchool');
      const [sStudent] = await db
        .insert(users)
        .values({
          name: 'School Student',
          email: email('schoolstudent'),
          password: 'x',
          role: 'student',
          school_id: school.id,
          status: 'active',
          ...stamps,
        })
        .returning();
      await post('sales', `/admin/users/${parent.id}/links`, {
        student_id: Number(sStudent.id),
      }).expect(404);
      await get('sales', `/admin/users/${sStudent.id}/links`).expect(403);
    });
  });
});
