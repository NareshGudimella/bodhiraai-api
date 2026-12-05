process.env.TZ = 'UTC';

import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import sharp from 'sharp';
import { eq, inArray } from 'drizzle-orm';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { hashPassword } from '../src/auth/password';
import { TokenService } from '../src/auth/token.service';
import { loadEnv } from '../src/config/env';
import { DB, type Db } from '../src/db/db';
import {
  audit_logs,
  parent_student,
  personal_access_tokens,
  schools,
  student_invites,
  users,
} from '../src/db/schema';
import { stubIntegrations } from './integrations';
import { startS3Stub, STUB_STORAGE, type S3Stub } from './s3-stub';
import { createHash } from 'node:crypto';
import { MailService } from '../src/mail/mail.service';

loadEnv();

const PW = 'Str0ng!Passw0rd';

/** not in legacy (2026-12-05): white-label branding and the per-school sign-in page. Own schools and users, deleted afterwards. */
describe('Institution branding (e2e)', () => {
  let app: NestExpressApplication;
  let db: Db;
  let s3: S3Stub;
  const tag = Math.random().toString(36).slice(2, 8);
  const t: Record<string, string> = {};
  const ids: bigint[] = [];
  let a: bigint;
  let b: bigint;
  // The one Bodhira Direct school already exists: its settings are changed for one test and restored.
  let direct: { id: bigint; slug: string; settings: string | null };
  const slugA = `brand-a-${tag}`;
  const http = () => request(app.getHttpServer());
  const as = (who: string) => ({ Authorization: `Bearer ${t[who]}` });
  const email = (k: string) => `brand-${tag}-${k}@bodhira.test`;
  const put = (who: string, body: object) =>
    http().put('/api/v1/admin/branding').set(as(who)).send(body);
  const me = (who: string) =>
    http().get('/api/v1/auth/me').set(as(who)).expect(200);
  const login = (who: string, school?: string) =>
    http()
      .post('/api/v1/auth/login')
      .send({ identifier: email(who), password: PW, school });
  const logo = (color: string) =>
    sharp({
      create: { width: 64, height: 64, channels: 3, background: color },
    })
      .png()
      .toBuffer();

  beforeAll(async () => {
    s3 = await startS3Stub();
    process.env.R2_ENDPOINT = s3.endpoint;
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
    const mkSchool = async (name: string, extra = {}) =>
      (
        await db
          .insert(schools)
          .values({
            name: `${name} ${tag}`,
            slug: `brand-${name.toLowerCase()}-${tag}`,
            code: `B${name[0]}${tag.toUpperCase()}`,
            created_at: now,
            updated_at: now,
            ...extra,
          })
          .returning()
      )[0].id;
    a = await mkSchool('A');
    b = await mkSchool('B');
    direct = (await db.query.schools.findFirst({
      where: eq(schools.is_direct, true),
    }))!;
    const password = await hashPassword(PW);
    const mk = async (who: string, role: string, school: bigint) => {
      const [u] = await db
        .insert(users)
        .values({
          name: `Brand ${who}`,
          email: email(who),
          password,
          role,
          status: 'active',
          school_id: school,
          onboarded_at: now,
          created_at: now,
          updated_at: now,
        })
        .returning();
      ids.push(u.id);
      t[who] = await tokens.issue(u, 'e2e', [`role:${role}`]);
    };
    await mk('admin', 'admin', a);
    await mk('manager', 'branch_manager', a);
    await mk('teacher', 'teacher', a);
    await mk('parent', 'parent', a);
    await mk('student', 'student', a);
    await mk('adminB', 'admin', b);
    await mk('studentB', 'student', b);
  });

  afterAll(async () => {
    if (db) {
      await db
        .delete(student_invites)
        .where(inArray(student_invites.user_id, ids));
      await db
        .delete(personal_access_tokens)
        .where(inArray(personal_access_tokens.tokenable_id, ids));
      await db.delete(audit_logs).where(inArray(audit_logs.user_id, ids));
      await db.delete(users).where(inArray(users.id, ids));
      await db.delete(schools).where(inArray(schools.id, [a, b]));
    }
    if (db && direct)
      await db
        .update(schools)
        .set({ settings: direct.settings })
        .where(eq(schools.id, direct.id));
    await s3?.close();
    delete process.env.R2_ENDPOINT;
    await app?.close();
  });

  it('only the institution admin reaches the settings', async () => {
    for (const who of ['manager', 'teacher', 'student'])
      await http().get('/api/v1/admin/branding').set(as(who)).expect(403);
    const res = await http()
      .get('/api/v1/admin/branding')
      .set(as('admin'))
      .expect(200);
    expect(res.body.data).toMatchObject({
      enabled: false,
      name: `A ${tag}`,
      logo: null,
      colours: 'logo',
      primary: null,
      brand: null,
    });
    expect(res.body.data.theme.on_brand).toBe('#FFFFFF');
  });

  it('nobody sees branding while it is off', async () => {
    expect((await me('student')).body.data.school.branding).toBeNull();
    await http().get(`/api/v1/schools/${slugA}/login-branding`).expect(404);
  });

  it('validates the settings', async () => {
    const res = await put('admin', {
      enabled: true,
      name: 'x'.repeat(61),
      colours: 'custom',
      primary: 'red',
    }).expect(422);
    expect(Object.keys(res.body.errors).sort()).toEqual([
      'brand',
      'name',
      'primary',
    ]);
    await put('admin', { enabled: true, colours: 'rainbow' }).expect(422);
    await put('manager', { enabled: true, colours: 'logo' }).expect(403);
  });

  it('custom colours are derived, and the student of the school gets them', async () => {
    const res = await put('admin', {
      enabled: true,
      name: ' Acme Academy ',
      colours: 'custom',
      primary: '#1d4ed8',
      brand: '#0b1d4d',
    }).expect(200);
    expect(res.body.data).toMatchObject({
      enabled: true,
      name: 'Acme Academy',
      colours: 'custom',
      primary: '#1D4ED8',
      brand: '#0B1D4D',
    });
    expect(res.body.data.theme).toMatchObject({
      primary: '#1D4ED8',
      brand: '#0B1D4D',
      on_brand: '#FFFFFF',
    });
    expect(res.body.data.theme.primary_dark).toMatch(/^#[0-9A-F]{6}$/);
    const branding = (await me('student')).body.data.school.branding;
    expect(branding).toMatchObject({
      name: 'Acme Academy',
      logo: null,
      theme: res.body.data.theme,
    });
    expect(Object.keys(branding.theme).sort()).toEqual([
      'accent',
      'brand',
      'brand_lift',
      'brand_mid',
      'on_brand',
      'primary',
      'primary_dark',
      'primary_light',
    ]);
    // A light brand colour gets dark text.
    const light = await put('admin', {
      enabled: true,
      colours: 'custom',
      primary: '#1D4ED8',
      brand: '#F5E9C8',
    }).expect(200);
    expect(light.body.data.theme.on_brand).toBe('#1A1A1A');
    expect(light.body.data.name).toBe(`A ${tag}`); // blank name: the school's
    await put('admin', {
      enabled: true,
      name: 'Acme Academy',
      colours: 'custom',
      primary: '#1D4ED8',
      brand: '#0B1D4D',
    }).expect(200);
  });

  it('everyone in the institute gets it (not other schools), with the sign-in link', async () => {
    for (const who of ['admin', 'manager', 'teacher', 'parent', 'student']) {
      const br = (await me(who)).body.data.school.branding;
      expect(br).toMatchObject({
        name: 'Acme Academy',
        login_url: expect.stringMatching(new RegExp(`/login/${slugA}$`)),
      });
    }
    expect((await me('studentB')).body.data.school.branding).toBeNull();
    // The other school's own settings are separate.
    const other = await http()
      .get('/api/v1/admin/branding')
      .set(as('adminB'))
      .expect(200);
    expect(other.body.data.enabled).toBe(false);
  });

  it('a parent with no school takes the school their children share', async () => {
    const [stu] = await db
      .select()
      .from(users)
      .where(eq(users.email, email('student')));
    const [par] = await db
      .insert(users)
      .values({
        name: 'Orphan parent',
        email: email('orphan'),
        password: 'x',
        role: 'parent',
        status: 'active',
        created_at: new Date(),
        updated_at: new Date(),
      })
      .returning();
    ids.push(par.id);
    await db.insert(parent_student).values({
      parent_id: par.id,
      student_id: stu.id,
      created_at: new Date(),
      updated_at: new Date(),
    });
    const tok = await app.get(TokenService).issue(par, 'e2e', ['role:parent']);
    const res = await http()
      .get('/api/v1/auth/me')
      .set({ Authorization: `Bearer ${tok}` })
      .expect(200);
    expect(res.body.data.school.branding.name).toBe('Acme Academy');
    await db.delete(parent_student).where(eq(parent_student.parent_id, par.id));
  });

  it('logo: upload, theme from the logo, remove', async () => {
    const png = await logo('#d62828');
    await http()
      .post('/api/v1/admin/branding/logo')
      .set(as('manager'))
      .attach('logo', png, 'logo.png')
      .expect(403);
    await http()
      .post('/api/v1/admin/branding/logo')
      .set(as('admin'))
      .expect(422);
    await http()
      .post('/api/v1/admin/branding/logo')
      .set(as('admin'))
      .attach('logo', Buffer.from('not an image'), 'logo.png')
      .expect(422);
    const up = await http()
      .post('/api/v1/admin/branding/logo')
      .set(as('admin'))
      .attach('logo', png, 'logo.png')
      .expect(200);
    expect(up.body.data.logo).toMatch(/\/files\/schools\/\d+\/logo\/.+\?exp=/);
    expect(
      [...s3.objects.keys()].some((k) => k.includes(`schools/${a}/logo/`)),
    ).toBe(true);
    // Custom colours still win; switch to "from the logo".
    const res = await put('admin', {
      enabled: true,
      name: 'Acme Academy',
      colours: 'logo',
    }).expect(200);
    expect(res.body.data.theme.primary).toMatch(/^#D[0-9A-F]{5}$/);
    const branding = (await me('student')).body.data.school.branding;
    expect(branding.logo).toBe(
      up.body.data.logo.replace(/\?.*$/, '') +
        branding.logo.slice(branding.logo.indexOf('?')),
    );
    const del = await http()
      .delete('/api/v1/admin/branding/logo')
      .set(as('admin'))
      .expect(200);
    expect(del.body.data.logo).toBeNull();
    expect(
      [...s3.objects.keys()].some((k) => k.includes(`schools/${a}/logo/`)),
    ).toBe(false);
    const actions = (
      await db
        .select({ action: audit_logs.action })
        .from(audit_logs)
        .where(eq(audit_logs.school_id, a))
    ).map((r) => r.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        'school.branding_updated',
        'school.logo_updated',
        'school.logo_removed',
      ]),
    );
  });

  it('login-branding is public for an enabled school only', async () => {
    const png = await logo('#2a9d8f');
    await http()
      .post('/api/v1/admin/branding/logo')
      .set(as('admin'))
      .attach('logo', png, 'logo.png')
      .expect(200);
    const res = await http()
      .get(`/api/v1/schools/${slugA}/login-branding`)
      .expect(200);
    expect(Object.keys(res.body.data).sort()).toEqual([
      'logo',
      'name',
      'slug',
      'theme',
    ]);
    expect(res.body.data).toMatchObject({ slug: slugA, name: 'Acme Academy' });
    // The anonymous logo link is served.
    const file = await http()
      .get(
        new URL(res.body.data.logo).pathname +
          new URL(res.body.data.logo).search,
      )
      .expect(200);
    expect(file.headers['content-type']).toMatch(/image\//);
    await http().get('/api/v1/schools/nope-nope/login-branding').expect(404);
    await http()
      .get(`/api/v1/schools/brand-b-${tag}/login-branding`)
      .expect(404);
    await db
      .update(schools)

      .set({ settings: JSON.stringify({ branding: { enabled: true } }) })
      .where(eq(schools.id, direct.id));
    await http()
      .get(`/api/v1/schools/${direct.slug}/login-branding`)
      .expect(404);
    await put('admin', { enabled: false, colours: 'logo' }).expect(200);
    await http().get(`/api/v1/schools/${slugA}/login-branding`).expect(404);
    expect((await me('student')).body.data.school.branding).toBeNull();
  });

  it('login with `school`: members sign in, others get the wrong-password 422', async () => {
    const wrong = await login('student', undefined)
      .send({ identifier: email('student'), password: 'nope' })
      .expect(422);
    // 8 sign-ins a minute per address
    for (const who of ['student', 'teacher', 'admin'])
      await login(who, slugA).expect(200);
    await login('student').expect(200);
    const other = await login('studentB', slugA).expect(422);
    const unknown = await login('student', 'no-such-school').expect(422);
    expect(other.body).toEqual(wrong.body);
    expect(unknown.body).toEqual(wrong.body);
    expect(other.body.errors.identifier).toEqual([
      'These credentials do not match our records.',
    ]);
  });

  it('invite peek carries the school branding', async () => {
    await put('admin', {
      enabled: true,
      colours: 'custom',
      primary: '#1D4ED8',
      brand: '#0B1D4D',
    }).expect(200);
    const token = 'brandtoken' + tag;
    const [inv] = await db
      .insert(users)
      .values({
        name: 'Invited',
        email: email('inv'),
        password: 'x',
        role: 'student',
        status: 'invited',
        school_id: a,
        created_at: new Date(),
        updated_at: new Date(),
      })
      .returning();
    ids.push(inv.id);
    await db.insert(student_invites).values({
      user_id: inv.id,
      token_hash: createHash('sha256').update(token).digest('hex'),
      expires_at: new Date(Date.now() + 86_400_000),
      created_at: new Date(),
    });
    const res = await http()
      .post('/api/v1/auth/invite/peek')
      .send({ token })
      .expect(200);
    expect(res.body.data.branding).toMatchObject({
      name: `A ${tag}`,
      theme: { primary: '#1D4ED8', on_brand: '#FFFFFF' },
    });
    await put('admin', { enabled: false, colours: 'logo' }).expect(200);
    const off = await http()
      .post('/api/v1/auth/invite/peek')
      .send({ token })
      .expect(200);
    expect(off.body.data.branding).toBeNull();
  });

  it('teachers and parents are invited like students, with the sign-in link in the email', async () => {
    await put('admin', {
      enabled: true,
      colours: 'custom',
      primary: '#1D4ED8',
      brand: '#0B1D4D',
    }).expect(200);
    const sent: { to: { address: string }; text: string }[] = [];
    const spy = jest
      .spyOn(app.get(MailService), 'send')
      .mockImplementation((m) => (sent.push(m), Promise.resolve()));
    for (const role of ['teacher', 'parent']) {
      const res = await http()
        .post('/api/v1/admin/users')
        .set(as('admin'))
        .send({ role, name: `Invited ${role}`, email: email(`new-${role}`) })
        .expect(201);
      const d = res.body.data;
      expect(d).toMatchObject({
        status: 'invited',
        onboarding_required: false,
        invite: { login_url: expect.stringContaining(`/login/${slugA}`) },
      });
      ids.push(BigInt(d.id));
      const token = d.invite.url.split('/invite/')[1];
      for (
        let i = 0;
        i < 50 && !sent.some((m) => m.to.address === email(`new-${role}`));
        i++
      )
        await new Promise((r) => setTimeout(r, 20));
      expect(
        sent.find((m) => m.to.address === email(`new-${role}`))!.text,
      ).toContain(`Next time, sign in at ${d.invite.login_url}`);
      // resend works for them too
      await http()
        .post(`/api/v1/admin/users/${d.id}/invite`)
        .set(as('admin'))
        .send({ notify: false })
        .expect(200);
      const stale = await http()
        .post('/api/v1/auth/invite/peek')
        .send({ token });
      expect(stale.status).toBe(422); // the old link stopped working
    }
    spy.mockRestore();
  });

  it('a teacher accepts an invite and lands without onboarding, branded', async () => {
    const issued = await http()
      .post('/api/v1/admin/users')
      .set(as('admin'))
      .send({ role: 'teacher', name: 'Accepting teacher', email: email('acc') })
      .expect(201);
    ids.push(BigInt(issued.body.data.id));
    const token = issued.body.data.invite.url.split('/invite/')[1];
    const peek = await http()
      .post('/api/v1/auth/invite/peek')
      .send({ token })
      .expect(200);
    expect(peek.body.data.branding.login_url).toContain(`/login/${slugA}`);
    const res = await http()
      .post('/api/v1/auth/invite/accept')
      .send({ token, password: PW, password_confirmation: PW })
      .expect(200);
    expect(res.body.data.user).toMatchObject({
      role: 'teacher',
      onboarding_required: false,
      school: { branding: { name: `A ${tag}` } },
    });
    await put('admin', { enabled: false, colours: 'logo' }).expect(200);
  });
});
