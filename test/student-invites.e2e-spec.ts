process.env.TZ = 'UTC';

import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { and, eq, inArray, like, ne } from 'drizzle-orm';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { hashPassword } from '../src/auth/password';
import { SessionCleanup } from '../src/auth/session-cleanup';
import { TokenService } from '../src/auth/token.service';
import { loadEnv } from '../src/config/env';
import { DB, type Db } from '../src/db/db';
import {
  audit_logs,
  branches,
  notifications,
  personal_access_tokens,
  schools,
  student_invites,
  users,
} from '../src/db/schema';
import { CmWhatsappClient } from '../src/integrations/cm-whatsapp.client';
import { MailService, type MailMessage } from '../src/mail/mail.service';
import { stubIntegrations } from './integrations';

loadEnv();

const PW = 'Str0ng!Passw0rd';

/** not in legacy (2026-12-05): student invites and onboarding. Its own school, branches and users, all deleted afterwards. */
describe('Student invites and onboarding (e2e)', () => {
  let app: NestExpressApplication;
  let db: Db;
  let mail: jest.SpyInstance<Promise<void>, [MailMessage]>;
  let wa: jest.SpyInstance;
  let integrations: ReturnType<typeof stubIntegrations>;
  const tag = Math.random().toString(36).slice(2, 8);
  const t: Record<string, string> = {};
  let schoolId: bigint;
  let north: bigint;
  let south: bigint;
  const http = () => request(app.getHttpServer());
  const as = (who: string) => ({ Authorization: `Bearer ${t[who]}` });
  const email = (k: string) => `inv-${tag}-${k}@bodhira.test`;
  const tokenOf = (url: string) => url.split('/invite/')[1];
  const create = (who: string, body: object) =>
    http()
      .post('/api/v1/admin/users')
      .set(as(who))
      .send({ role: 'student', name: 'Invitee', ...body });
  const accept = (token: string, password = PW) =>
    http()
      .post('/api/v1/auth/invite/accept')
      .send({ token, password, password_confirmation: password });
  /** The email goes out in the background. */
  const sentMail = async (to: string) => {
    for (let i = 0; i < 50; i++) {
      const m = mail.mock.calls
        .map((c) => c[0])
        .find((x) => x.to.address === to);
      if (m) return m;
      await new Promise((r) => setTimeout(r, 20));
    }
    return undefined;
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = configureApp(
      moduleRef.createNestApplication<NestExpressApplication>(),
    );
    await app.init();
    db = app.get<Db>(DB);
    mail = jest
      .spyOn(app.get(MailService), 'send')
      .mockResolvedValue(undefined);
    integrations = stubIntegrations(app);
    wa = jest
      .spyOn(app.get(CmWhatsappClient), 'sendTemplate')
      .mockResolvedValue('ref');
    const tokens = app.get(TokenService);
    const now = new Date();
    const [s] = await db
      .insert(schools)
      .values({
        name: `Invite ${tag}`,
        slug: `invite-${tag}`,
        code: `IV${tag.toUpperCase()}`,
        max_students: 4,
        max_branches: 3,
        created_at: now,
        updated_at: now,
      })
      .returning();
    schoolId = s.id;
    const mk = async (name: string) =>
      (
        await db
          .insert(branches)
          .values({
            school_id: schoolId,
            name: `${name} ${tag}`,
            created_at: now,
            updated_at: now,
          })
          .returning()
      )[0].id;
    north = await mk('North');
    south = await mk('South');
    for (const [who, role, branch] of [
      ['admin', 'admin', null],
      ['manager', 'branch_manager', north],
      ['southManager', 'branch_manager', south],
    ] as const) {
      const [u] = await db
        .insert(users)
        .values({
          name: `Inv ${who}`,
          email: email(who),
          password: 'x',
          role,
          status: 'active',
          school_id: schoolId,
          branch_id: branch,
          created_at: now,
          updated_at: now,
        })
        .returning();
      t[who] = await tokens.issue(u, 'e2e', [`role:${role}`]);
    }
  });

  afterAll(async () => {
    if (db) {
      const mine = (
        await db
          .select({ id: users.id })
          .from(users)
          .where(eq(users.school_id, schoolId))
      ).map((u) => u.id);
      if (mine.length) {
        await db
          .delete(personal_access_tokens)
          .where(inArray(personal_access_tokens.tokenable_id, mine));
        await db.delete(audit_logs).where(inArray(audit_logs.user_id, mine));
        await db
          .delete(notifications)
          .where(inArray(notifications.notifiable_id, mine));
      }
      await db.delete(users).where(eq(users.school_id, schoolId));
      await db.delete(branches).where(eq(branches.school_id, schoolId));
      await db.delete(schools).where(eq(schools.id, schoolId));
    }
    await app?.close();
  });

  let student: { id: number; token: string };

  it('an admin creates an invited student: invite url, email, seat counted', async () => {
    const res = await create('admin', {
      email: email('s1'),
      grade: '9',
      branch_id: String(north),
    }).expect(201);
    expect(res.body.data).toMatchObject({
      name: 'Invitee',
      status: 'invited',
      onboarding_required: true,
      invite: { sent: { email: true, whatsapp: false } },
    });
    const url: string = res.body.data.invite.url;
    expect(url).toMatch(/\/invite\/[A-Za-z0-9_-]{43}$/);
    expect(Date.parse(res.body.data.invite.expires_at)).toBeGreaterThan(
      Date.now() + 6 * 86_400_000,
    );
    student = { id: res.body.data.id, token: tokenOf(url) };

    const m = (await sentMail(email('s1')))!;
    expect(m.subject).toBe(`You're invited to Bodhira AI · Invite ${tag}`);
    expect(m.text).toContain(url);
    expect(m.text).toContain('This link expires in 7 days.');
    // not in legacy (2026-12-06): the install link (no branded page here: the site's own).
    expect(m.text).toMatch(/Get the app: https?:\/\/\S+\/get-app$/m);
    // Only the hash is stored.
    const rows = await db
      .select()
      .from(student_invites)
      .where(eq(student_invites.user_id, BigInt(student.id)));
    expect(rows).toHaveLength(1);
    expect(rows[0].token_hash).not.toContain(student.token);
    expect(rows[0].sent_email_at).not.toBeNull();
    // not in legacy (2026-12-06): the admin sees when it was sent; the send is audited.
    const invite = {
      sent_email_at: expect.any(String),
      sent_whatsapp_at: null,
      expires_at: expect.any(String),
    };
    const detail = await http()
      .get(`/api/v1/admin/users/${student.id}`)
      .set(as('admin'))
      .expect(200);
    expect(detail.body.data.invite).toEqual(invite);
    const list = await http()
      .get('/api/v1/admin/users')
      .query({ role: 'student', per_page: 100 })
      .set(as('admin'))
      .expect(200);
    expect(
      (list.body.data as { id: number; invite: unknown }[]).find(
        (u) => u.id === student.id,
      )?.invite,
    ).toEqual(invite);
    expect(
      await db.$count(
        audit_logs,
        and(
          eq(audit_logs.action, 'user.invite_sent'),
          eq(audit_logs.subject_id, BigInt(student.id)),
        ),
      ),
    ).toBe(1);
    // 1 of 4 seats.
    const seats = await http()
      .get('/api/v1/admin/users/seats')
      .set(as('admin'))
      .expect(200);
    expect(seats.body.data.students_used).toBe(1);
  });

  it('lists a student in no class yet under any academic year', async () => {
    const r = await create('admin', { email: email('yr'), grade: '9' });
    const res = await http()
      .get('/api/v1/admin/users')
      .query({ role: 'student', academic_year: '2031-32', per_page: 100 })
      .set(as('admin'))
      .expect(200);
    const ids = (res.body.data as { id: number }[]).map((u) => u.id);
    expect(ids).toContain(r.body.data.id);
    // Free the seat: the test school allows only a few students.
    await db.delete(users).where(eq(users.id, BigInt(r.body.data.id)));
  });

  it('requires a password only when not inviting', async () => {
    const res = await create('admin', { invite: false, grade: '9' });
    expect(res.status).toBe(422);
    expect(res.body.errors.password).toBeDefined();
  });

  it('an invited student cannot sign in with the placeholder password (403 account_invited after the right one)', async () => {
    // The password is unusable: a wrong guess is the normal 422.
    await http()
      .post('/api/v1/auth/login')
      .send({ identifier: email('s1'), password: PW })
      .expect(422);
    // With a usable password but still 'invited' (an admin typed one in the DB), login says why.
    await db
      .update(users)
      .set({ password: await hashPassword(PW) })
      .where(eq(users.id, BigInt(student.id)));
    const res = await http()
      .post('/api/v1/auth/login')
      .send({ identifier: email('s1'), password: PW })
      .expect(403);
    expect(res.body.code).toBe('account_invited');
    expect(res.body.message).toContain("isn't set up yet");
  });

  it('peeks and accepts: a session, single use', async () => {
    const peek = await http()
      .post('/api/v1/auth/invite/peek')
      .send({ token: student.token })
      .expect(200);
    expect(peek.body.data).toMatchObject({
      name: 'Invitee',
      school: `Invite ${tag}`,
    });
    expect(peek.body.data.email_masked).toMatch(/\*\*\*@bodhira\.test$/);
    expect(peek.body.data.phone_masked).toBeNull();
    expect(peek.body.data.expires_at).toBeTruthy();

    const bad = await http().post('/api/v1/auth/invite/accept').send({
      token: student.token,
      password: PW,
      password_confirmation: 'no',
    });
    expect(bad.status).toBe(422);

    const ok = await accept(student.token).expect(200);
    expect(ok.body.data.token).toBeTruthy();
    expect(ok.body.data.refresh_token).toBeTruthy();
    expect(ok.body.data.user).toMatchObject({
      status: 'active',
      email_verified: true,
      onboarding_required: true,
    });
    const [u] = await db
      .select()
      .from(users)
      .where(eq(users.id, BigInt(student.id)));
    expect(u.status).toBe('active');
    expect(u.email_verified_at).not.toBeNull();

    for (const path of ['peek', 'accept']) {
      const again = await http().post(`/api/v1/auth/invite/${path}`).send({
        token: student.token,
        password: PW,
        password_confirmation: PW,
      });
      expect(again.status).toBe(422);
      expect(again.body.code).toBe('invite_invalid');
    }
    // And the new password signs in.
    const login = await http()
      .post('/api/v1/auth/login')
      .send({ identifier: email('s1'), password: PW })
      .expect(200);
    t.student = login.body.data.token;
  });

  it('unknown, expired and revoked tokens are all invite_invalid', async () => {
    const r = await create('admin', { email: email('s2'), grade: '9' });
    const token = tokenOf(r.body.data.invite.url);
    const id = BigInt(r.body.data.id);
    await db
      .update(student_invites)
      .set({ expires_at: new Date(Date.now() - 1000) })
      .where(eq(student_invites.user_id, id));
    const msgs = new Set<string>();
    for (const tk of [token, 'nope', 'x'.repeat(43)]) {
      const res = await http()
        .post('/api/v1/auth/invite/peek')
        .send({ token: tk });
      expect(res.status).toBe(422);
      expect(res.body.code).toBe('invite_invalid');
      msgs.add(res.body.message);
    }
    expect(msgs.size).toBe(1);
    expect((await accept(token)).body.code).toBe('invite_invalid');
  });

  it('resend revokes the old link and gives a working new one', async () => {
    const r = await create('admin', { email: email('s3'), grade: '9' });
    const old = tokenOf(r.body.data.invite.url);
    const id = r.body.data.id;
    const res = await http()
      .post(`/api/v1/admin/users/${id}/invite`)
      .set(as('admin'))
      .expect(200);
    const fresh = tokenOf(res.body.data.url);
    expect(fresh).not.toBe(old);
    expect(res.body.data.sent.email).toBe(true);
    const peekOld = await http()
      .post('/api/v1/auth/invite/peek')
      .send({ token: old });
    expect(peekOld.body.code).toBe('invite_invalid');
    await http()
      .post('/api/v1/auth/invite/peek')
      .send({ token: fresh })
      .expect(200);
    const rows = await db
      .select()
      .from(student_invites)
      .where(eq(student_invites.user_id, BigInt(id)));
    expect(rows.filter((x) => !x.revoked_at && !x.used_at)).toHaveLength(1);
    // not in legacy (2026-12-06): audited.
    expect(
      await db.$count(
        audit_logs,
        and(
          eq(audit_logs.action, 'user.invite_resent'),
          eq(audit_logs.subject_id, BigInt(id)),
        ),
      ),
    ).toBe(1);
    // Copy link (notify: false): a fresh working link, nothing sent.
    mail.mockClear();
    const quiet = await http()
      .post(`/api/v1/admin/users/${id}/invite`)
      .set(as('admin'))
      .send({ notify: false })
      .expect(200);
    expect(quiet.body.data.sent).toEqual({ email: false, whatsapp: false });
    await new Promise((r) => setTimeout(r, 50));
    expect(mail).not.toHaveBeenCalled();
    await http()
      .post('/api/v1/auth/invite/peek')
      .set('X-Forwarded-For', '10.7.0.1') // own address: the per-IP auth limit
      .send({ token: tokenOf(quiet.body.data.url) })
      .expect(200);
    // Not for a student who already accepted.
    const done = await http()
      .post(`/api/v1/admin/users/${student.id}/invite`)
      .set(as('admin'));
    expect(done.status).toBe(422);
    expect(done.body.code).toBe('not_invited');
    // Deactivating an invited student kills the link.
    await http()
      .post(`/api/v1/admin/users/${id}/toggle`)
      .set(as('admin'))
      .expect(200);
    const dead = await http()
      .post('/api/v1/auth/invite/peek')
      .set('X-Forwarded-For', '10.7.0.2')
      .send({ token: tokenOf(quiet.body.data.url) });
    expect([dead.status, dead.body.code]).toEqual([422, 'invite_invalid']);
  });

  it('delivers by WhatsApp when active, with a template and a phone', async () => {
    integrations.set('whatsapp', {
      enabled: true,
      api_key: 'k',
      namespace: 'ns',
      invite_template: 'student_invite',
    });
    const res = await create('admin', {
      phone: `9${Math.floor(Math.random() * 1e9)
        .toString()
        .padStart(9, '0')}`,
      grade: '9',
    });
    expect(res.status).toBe(201);
    integrations.reset('whatsapp');
    expect(res.body.data.invite.sent).toEqual({ email: false, whatsapp: true });
    for (let i = 0; i < 50 && !wa.mock.calls.length; i++)
      await new Promise((r) => setTimeout(r, 20));
    const [, , template, params] = wa.mock.calls[0];
    expect(template).toBe('student_invite');
    expect(params).toEqual([
      'Invitee',
      `Invite ${tag}`,
      res.body.data.invite.url,
    ]);
    // not in legacy (2026-12-06): with {{4}} switched on, the app link goes too.
    integrations.set('whatsapp', {
      enabled: true,
      api_key: 'k',
      namespace: 'ns',
      invite_template: 'student_invite',
      invite_app_link: true,
    });
    wa.mockClear();
    await http()
      .post(`/api/v1/admin/users/${res.body.data.id}/invite`)
      .set(as('admin'))
      .expect(200);
    integrations.reset('whatsapp');
    for (let i = 0; i < 50 && !wa.mock.calls.length; i++)
      await new Promise((r) => setTimeout(r, 20));
    const again = wa.mock.calls[0][3] as string[];
    expect(again).toHaveLength(4);
    expect(again[3]).toMatch(/^https?:\/\/\S+\/get-app$/);
    // Seats: 4 of 4 used now, the next one is refused.
    const full = await create('admin', { grade: '9' });
    expect(full.status).toBe(422);
    expect(full.body.errors.role[0]).toContain('Student limit reached');
  });

  it('branch manager scope: no invite or resend across branches', async () => {
    await db.delete(users).where(eq(users.email, email('s2')));
    const mine = await create('manager', { email: email('m1'), grade: '9' });
    // A manager's student is always in its branch, whatever branch_id says.
    const [u] = await db
      .select()
      .from(users)
      .where(eq(users.id, BigInt(mine.body.data.id)));
    expect(u.branch_id).toBe(north);
    const other = await http()
      .post(`/api/v1/admin/users/${mine.body.data.id}/invite`)
      .set(as('southManager'));
    expect(other.status).toBe(403);
    await http()
      .post(`/api/v1/admin/users/${mine.body.data.id}/invite`)
      .set(as('manager'))
      .expect(200);
  });

  it('a student set up with a password still needs onboarding', async () => {
    await db.delete(users).where(eq(users.email, email('m1')));
    const r = await create('admin', {
      email: email('pw'),
      password: PW,
      grade: '9',
    }).expect(201);
    expect(r.body.data).toMatchObject({
      status: 'active',
      onboarding_required: true,
      invite: null,
    });
    const login = await http()
      .post('/api/v1/auth/login')
      .send({ identifier: email('pw'), password: PW })
      .expect(200);
    expect(login.body.data.user.onboarding_required).toBe(true);
    await db.delete(users).where(eq(users.email, email('pw')));
  });

  describe('onboarding', () => {
    it('shows the profile, locale and no parents', async () => {
      const res = await http()
        .get('/api/v1/me/onboarding')
        .set(as('student'))
        .expect(200);
      expect(res.body.data).toMatchObject({
        profile: { name: 'Invitee', dob: null, gender: null, avatar: null },
        locale: 'en',
        parents: [],
        parent_request: null,
      });
      // Students only.
      await http().get('/api/v1/me/onboarding').set(as('admin')).expect(403);
    });

    it('a student can set name, dob and gender; language and appearance', async () => {
      const p = await http()
        .post('/api/v1/me/profile')
        .set(as('student'))
        .field('name', 'Invitee Kumar')
        .field('dob', '2012-05-31')
        .field('gender', 'female')
        .expect(200);
      expect(p.body.data).toMatchObject({
        name: 'Invitee Kumar',
        gender: 'female',
        dob: '2012-05-31',
      });
      await http()
        .post('/api/v1/me/locale')
        .set(as('student'))
        .send({ locale: 'te' })
        .expect(200);
      await http()
        .patch('/api/v1/me/preferences')
        .set(as('student'))
        .send({ theme: 'dark' })
        .expect(200);
    });

    it('a parent request needs a phone or email, replaces the previous one and notifies the school', async () => {
      const bad = await http()
        .post('/api/v1/me/onboarding/parent')
        .set(as('student'))
        .send({ name: 'Ravi' });
      expect(bad.status).toBe(422);
      await http()
        .post('/api/v1/me/onboarding/parent')
        .set(as('student'))
        .send({ name: 'Ravi', phone: '9000000001', relation: 'father' })
        .expect(200);
      await http()
        .post('/api/v1/me/onboarding/parent')
        .set(as('student'))
        .send({ name: 'Ravi K', email: 'ravi@example.com' })
        .expect(200);
      const res = await http()
        .get('/api/v1/me/onboarding')
        .set(as('student'))
        .expect(200);
      expect(res.body.data.parent_request).toMatchObject({
        name: 'Ravi K',
        email: 'ravi@example.com',
        phone: null,
      });

      const detail = await http()
        .get(`/api/v1/admin/users/${student.id}`)
        .set(as('admin'))
        .expect(200);
      expect(detail.body.data.parent_contact_requests).toHaveLength(1);
      // not in legacy (2026-12-06): who handled it (nobody yet).
      expect(detail.body.data.parent_contact_requests[0].handled_by).toBeNull();
      const reqId = detail.body.data.parent_contact_requests[0].id;

      const admin = await db.query.users.findFirst({
        where: eq(users.email, email('admin')),
      });
      const n = await db
        .select()
        .from(notifications)
        .where(eq(notifications.notifiable_id, admin!.id));
      expect(
        n.some((x) => x.data.includes('Invitee Kumar added a parent contact')),
      ).toBe(true);

      // Scoped like the student: the other branch's manager can't handle it.
      await http()
        .post(`/api/v1/admin/parent-contacts/${reqId}/status`)
        .set(as('southManager'))
        .send({ status: 'dismissed' })
        .expect(403);
      await http()
        .post(`/api/v1/admin/parent-contacts/${reqId}/status`)
        .set(as('admin'))
        .send({ status: 'bogus' })
        .expect(422);
      await http()
        .post(`/api/v1/admin/parent-contacts/${reqId}/status`)
        .set(as('admin'))
        .send({ status: 'dismissed' })
        .expect(200);
      const after = await http()
        .get(`/api/v1/admin/users/${student.id}`)
        .set(as('admin'));
      expect(after.body.data.parent_contact_requests).toHaveLength(0);
      const logged = await db.query.audit_logs.findFirst({
        where: and(
          eq(audit_logs.action, 'parent_contact.status_changed'),
          eq(audit_logs.subject_id, BigInt(reqId)),
        ),
      });
      expect(logged?.changes).toBe(
        '{"status":"dismissed","previous_status":"pending"}',
      );
    });

    it('completes onboarding', async () => {
      const res = await http()
        .post('/api/v1/me/onboarding/complete')
        .set(as('student'))
        .expect(200);
      expect(res.body.data.onboarding_required).toBe(false);
      const me = await http()
        .get('/api/v1/auth/me')
        .set(as('student'))
        .expect(200);
      expect(me.body.data.onboarding_required).toBe(false);
    });
  });

  it('existing users are not forced into onboarding (backfill)', async () => {
    const login = await http()
      .post('/api/v1/auth/login')
      .send({ identifier: 'student@bodhira.test', password: 'password' });
    expect(login.status).toBe(200);
    expect(login.body.data.user.onboarding_required).toBe(false);
    // Students made another way (self sign-up, teacher roster) are onboarded too: the column defaults to now().
    const [row] = await db
      .select()
      .from(users)
      .where(eq(users.email, 'student@bodhira.test'));
    expect(row.onboarded_at).not.toBeNull();
  });

  it('CSV import with invite=true returns an invite_url per row', async () => {
    await db
      .delete(users)
      .where(and(eq(users.school_id, schoolId), eq(users.role, 'student')));
    const res = await http()
      .post('/api/v1/admin/imports/students')
      .set(as('admin'))
      .send({
        invite: true,
        rows: [
          { name: 'Imp One', grade: '8', email: email('i1') },
          { name: 'Imp Two', grade: '8', password: PW },
        ],
      })
      .expect(200);
    const [a, b] = res.body.data.results;
    expect(a.student.invite_url).toMatch(/\/invite\/[A-Za-z0-9_-]{43}$/);
    expect(a.student.password).toBeNull();
    expect(b.student.invite_url).toBeNull();
    const [ua] = await db
      .select()
      .from(users)
      .where(eq(users.id, BigInt(a.student.id)));
    expect(ua.status).toBe('invited');
    const [ub] = await db
      .select()
      .from(users)
      .where(eq(users.id, BigInt(b.student.id)));
    expect(ub.status).toBe('active');
    expect(ub.onboarded_at).toBeNull();
    await accept(tokenOf(a.student.invite_url)).expect(200);

    // invite=false keeps the generated-password flow.
    const old = await http()
      .post('/api/v1/admin/imports/students')
      .set(as('admin'))
      .send({ invite: false, rows: [{ name: 'Imp Three', grade: '8' }] })
      .expect(200);
    expect(old.body.data.results[0].student.password).toBeTruthy();
    expect(old.body.data.results[0].student.invite_url).toBeNull();
  });

  it('cleanup purges invites revoked or expired over 90 days ago, never a live one', async () => {
    const owner = await db.query.users.findFirst({
      where: eq(users.email, email('admin')),
    });
    const day = 86_400_000;
    const mk = (extra: Partial<typeof student_invites.$inferInsert>) =>
      db
        .insert(student_invites)
        .values({
          user_id: owner!.id,
          token_hash: `purge-${tag}-${Math.random()}`,
          expires_at: new Date(Date.now() + 7 * day),
          created_at: new Date(),
          ...extra,
        })
        .returning({ id: student_invites.id });
    const [old] = await mk({ expires_at: new Date(Date.now() - 91 * day) });
    const [revoked] = await mk({ revoked_at: new Date(Date.now() - 91 * day) });
    const [recent] = await mk({
      revoked_at: new Date(Date.now() - 10 * day),
    });
    // The live one belongs to another user (one live invite per user).
    const other = await db.query.users.findFirst({
      where: and(
        eq(users.school_id, schoolId),
        ne(users.id, owner!.id),
        eq(users.status, 'active'), // no live invite of its own
      ),
    });
    const [live] = await mk({ user_id: other!.id });
    await app.get(SessionCleanup).purgeInvites();
    const left = (
      await db
        .select({ id: student_invites.id })
        .from(student_invites)
        .where(like(student_invites.token_hash, `purge-${tag}-%`))
    ).map((r) => r.id);
    expect(left).not.toContain(old.id);
    expect(left).not.toContain(revoked.id);
    expect(left).toEqual(expect.arrayContaining([recent.id, live.id]));
    await db
      .delete(student_invites)
      .where(like(student_invites.token_hash, `purge-${tag}-%`));
  });
});
