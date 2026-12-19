process.env.TZ = 'UTC';

import { randomBytes } from 'node:crypto';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { and, eq, inArray, like, lt, or, type SQL } from 'drizzle-orm';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { LoginAudit } from '../src/auth/login-audit.service';
import { hashPassword } from '../src/auth/password';
import { TokenService } from '../src/auth/token.service';
import { loadEnv } from '../src/config/env';
import { DB, type Db } from '../src/db/db';
import {
  audit_logs,
  login_events,
  password_reset_tokens,
  personal_access_tokens,
  schools,
  student_invites,
  users,
  web_handoff_codes,
} from '../src/db/schema';
import { createHash } from 'node:crypto';
import { sessionIdOf } from './session-id';

loadEnv();

const tag = randomBytes(3).toString('hex');
const PW = 'Password-123';
const CHROME =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

/** not in legacy (2026-12-05): login_events, the Login activity dashboard and the audit log list (super_admin only). Removes its own rows. */
describe('Login activity and audit log (e2e)', () => {
  let app: NestExpressApplication;
  let db: Db;
  let school: bigint;
  let audit: LoginAudit;
  const ids: bigint[] = [];
  let ipn = 0;
  const ip = () => `10.88.${(ipn >> 8) & 255}.${(ipn++ & 255) + 1}`;
  const email = (k: string) => `la-${tag}-${k}@bodhira.test`;
  const http = () => request(app.getHttpServer());
  const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
  const T: Record<string, string> = {};
  const ACT = '/api/v1/super/login-activity';

  async function mk(k: string, role = 'teacher', status = 'active') {
    const now = new Date();
    const [u] = await db
      .insert(users)
      .values({
        name: `LA ${k}`,
        email: email(k),
        password: await hashPassword(PW),
        role,
        status,
        school_id: ['teacher', 'student'].includes(role) ? school : null,
        phone: k === 'otp' ? `9${Math.floor(Math.random() * 1e9)}` : null,
        created_at: now,
        updated_at: now,
      })
      .returning();
    ids.push(u.id);
    return u;
  }
  const login = (
    identifier: string,
    password = PW,
    extra: object = {},
    from = ip(),
  ) =>
    http()
      .post('/api/v1/auth/login')
      .set('X-Forwarded-For', from)
      .set('User-Agent', CHROME)
      .send({ identifier, password, ...extra });
  const events = async (where: SQL | undefined) =>
    db.query.login_events.findMany({
      where,
      orderBy: (t, { asc }) => [asc(t.id)],
    });
  const last = async (from: string) =>
    (await events(eq(login_events.ip, from))).at(-1)!;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = configureApp(
      moduleRef.createNestApplication<NestExpressApplication>(),
    );
    await app.init();
    db = app.get<Db>(DB);
    audit = app.get(LoginAudit);
    const now = new Date();
    [{ id: school }] = await db
      .insert(schools)
      .values({
        name: `LoginAct ${tag}`,
        slug: `la-${tag}`,
        code: `LA${tag.toUpperCase()}`,
        created_at: now,
        updated_at: now,
      })
      .returning();
    const tokens = app.get(TokenService);
    for (const role of ['super_admin', 'accounts', 'sales', 'cms_manager']) {
      const u = await mk(role, role);
      T[role] = await tokens.issue(u, 'e2e');
    }
    const admin = await mk('admin', 'admin');
    await db
      .update(users)
      .set({ school_id: school })
      .where(eq(users.id, admin.id));
    T.admin = await tokens.issue(admin, 'e2e');
  });

  afterAll(async () => {
    if (db) {
      await db.delete(login_events).where(like(login_events.ip, '10.88.%'));
      if (ids.length) {
        await db.delete(login_events).where(inArray(login_events.user_id, ids));
        await db.delete(audit_logs).where(inArray(audit_logs.user_id, ids));
        await db
          .delete(personal_access_tokens)
          .where(inArray(personal_access_tokens.tokenable_id, ids));
        await db
          .delete(web_handoff_codes)
          .where(inArray(web_handoff_codes.user_id, ids));
        await db
          .delete(student_invites)
          .where(inArray(student_invites.user_id, ids));
        await db
          .delete(password_reset_tokens)
          .where(like(password_reset_tokens.email, `la-${tag}-%`));
        await db.delete(users).where(inArray(users.id, ids));
      }
      if (school) await db.delete(schools).where(eq(schools.id, school));
    }
    await app?.close();
  });

  it('records a successful password login with user, role, school, ip, device and session', async () => {
    const u = await mk('ok');
    const from = ip();
    const res = await login(u.email!, PW, { device: 'web' }, from).expect(200);
    const e = await last(from);
    expect(e).toMatchObject({
      user_id: u.id,
      role: 'teacher',
      school_id: school,
      event: 'login',
      method: 'password',
      app: 'web',
      result: 'success',
      identifier: null,
      device: 'Chrome on macOS',
    });
    expect(e.user_agent).toBe(CHROME);
    expect(e.session_id).toBe(sessionIdOf(res.body.data.access_token));
    // The mobile app: its own device name, a different user agent.
    const m = ip();
    await login(u.email!, PW, { device: 'Pixel 7' }, m)
      .set('User-Agent', 'okhttp/4.12.0')
      .expect(200);
    expect(await last(m)).toMatchObject({
      app: 'mobile',
      device: 'Bodhira app on Android',
    });
  });

  it('records wrong passwords (account known or not, identifier masked), inactive, invited and the school page', async () => {
    const u = await mk('wrong');
    const a = ip();
    await login(u.email!, 'nope-nope').expect(422); // not recorded: other ip
    await login(u.email!, 'nope-nope', {}, a).expect(422);
    expect(await last(a)).toMatchObject({
      user_id: u.id,
      identifier: null,
      result: 'failed',
      method: 'password',
    });
    const b = ip();
    const res = await login(`Nobody.${tag}@Example.com`, 'x', {}, b).expect(
      422,
    );
    expect(res.body.errors.identifier).toBeTruthy();
    expect(await last(b)).toMatchObject({
      user_id: null,
      identifier: 'No***@Example.com',
      result: 'failed',
    });
    const c = ip();
    await login('+91 98765-43210', 'x', {}, c).expect(422);
    expect((await last(c)).identifier).toBe('***210');
    const d = ip();
    await login('someuser', 'x', {}, d).expect(422);
    expect((await last(d)).identifier).toBe('so***');

    const hold = await mk('hold', 'teacher', 'on_hold');
    const e = ip();
    await login(hold.email!, PW, {}, e).expect(403);
    expect(await last(e)).toMatchObject({
      user_id: hold.id,
      result: 'inactive',
    });
    const inv = await mk('invited', 'student', 'invited');
    const f = ip();
    await login(inv.email!, PW, {}, f).expect(403);
    expect(await last(f)).toMatchObject({ user_id: inv.id, result: 'invited' });

    const g = ip();
    await login(u.email!, PW, { school: `no-such-${tag}` }, g).expect(422);
    expect(await last(g)).toMatchObject({
      method: 'school_page',
      result: 'failed',
      user_id: u.id,
    });
    // Never the password.
    const all = JSON.stringify(
      await events(or(eq(login_events.ip, a), eq(login_events.ip, g))),
      (_, v: unknown) => (typeof v === 'bigint' ? String(v) : v),
    );
    expect(all).not.toContain('nope-nope');
  });

  it('records a rate-limited login (the per-account limit) with the 429 unchanged', async () => {
    const who = `rl-${tag}@bodhira.test`;
    let status = 0;
    let from = '';
    for (let i = 0; i < 11; i++) {
      from = ip();
      status = (await login(who, 'x', {}, from)).status;
    }
    expect(status).toBe(429);
    expect(await last(from)).toMatchObject({
      result: 'rate_limited',
      method: 'password',
      identifier: 'rl***@bodhira.test',
    });
  });

  it('records the OTP, invite and handoff outcomes', async () => {
    const u = await mk('otp', 'student');
    const code = '123456';
    await db
      .update(users)
      .set({
        otp: await hashPassword(code),
        otp_expires_at: new Date(Date.now() + 600_000),
      })
      .where(eq(users.id, u.id));
    const verify = (otp: string, from: string, phone = u.phone) =>
      http()
        .post('/api/v1/auth/otp/verify')
        .set('X-Forwarded-For', from)
        .send({ phone, otp, device: 'web' });
    const a = ip();
    await verify('000000', a).expect(422);
    expect(await last(a)).toMatchObject({
      method: 'otp',
      result: 'otp_invalid',
      user_id: u.id,
    });
    const b = ip();
    await verify(code, b).expect(200);
    expect(await last(b)).toMatchObject({
      method: 'otp',
      result: 'success',
      user_id: u.id,
      app: 'web',
    });
    const c = ip(); // the code is used up
    await verify(code, c).expect(422);
    expect(await last(c)).toMatchObject({
      result: 'otp_expired',
      user_id: u.id,
    });
    const d = ip();
    await verify(code, d, '9000000001').expect(422);
    expect((await last(d)).identifier).toBe('***001');

    // Invite: unknown token fails, a real one succeeds.
    const e = ip();
    await http()
      .post('/api/v1/auth/invite/accept')
      .set('X-Forwarded-For', e)
      .send({ token: 'nope', password: PW, password_confirmation: PW })
      .expect(422);
    expect(await last(e)).toMatchObject({ method: 'invite', result: 'failed' });
    const inv = await mk('inv2', 'student', 'invited');
    const token = randomBytes(16).toString('hex');
    await db.insert(student_invites).values({
      user_id: inv.id,
      token_hash: createHash('sha256').update(token).digest('hex'),
      expires_at: new Date(Date.now() + 600_000),
      created_at: new Date(),
    });
    const f = ip();
    await http()
      .post('/api/v1/auth/invite/accept')
      .set('X-Forwarded-For', f)
      .send({ token, password: PW, password_confirmation: PW, device: 'web' })
      .expect(200);
    expect(await last(f)).toMatchObject({
      method: 'invite',
      result: 'success',
      user_id: inv.id,
    });

    // Handoff: a bad code fails, a real one succeeds.
    const g = ip();
    await http()
      .post('/api/v1/auth/web-handoff/redeem')
      .set('X-Forwarded-For', g)
      .send({ code: 'x'.repeat(43) })
      .expect(422);
    expect(await last(g)).toMatchObject({
      method: 'handoff',
      result: 'failed',
    });
    const issued = await http()
      .post('/api/v1/auth/web-handoff')
      .set(bearer(T.accounts))
      .send({ next: '/app' })
      .expect(200);
    const h = ip();
    await http()
      .post('/api/v1/auth/web-handoff/redeem')
      .set('X-Forwarded-For', h)
      .send({
        code: new URL(issued.body.data.url as string).searchParams.get('code'),
      })
      .expect(200);
    expect(await last(h)).toMatchObject({
      method: 'handoff',
      result: 'success',
      app: 'web',
    });
  });

  it('records logout, session revoke, logout-others, logout-all and a password reset', async () => {
    const u = await mk('out');
    const s = async (from: string) =>
      (await login(u.email!, PW, { device: 'web' }, from).expect(200)).body.data
        .access_token as string;
    const a = ip();
    const t1 = await s(ip());
    const t2 = await s(ip());
    await http()
      .post('/api/v1/auth/logout')
      .set(bearer(t1))
      .set('X-Forwarded-For', a)
      .expect(200);
    expect(await last(a)).toMatchObject({
      event: 'logout',
      user_id: u.id,
      result: 'success',
      session_id: sessionIdOf(t1),
    });
    const t3 = await s(ip());
    const b = ip();
    await http()
      .delete(`/api/v1/auth/sessions/${sessionIdOf(t3)}`)
      .set(bearer(t2))
      .set('X-Forwarded-For', b)
      .expect(200);
    expect(await last(b)).toMatchObject({
      event: 'session_revoked',
      session_id: sessionIdOf(t3),
    });
    const t4 = await s(ip());
    const c = ip();
    await http()
      .post('/api/v1/auth/logout-others')
      .set(bearer(t2))
      .set('X-Forwarded-For', c)
      .expect(200);
    expect((await last(c)).event).toBe('logout_others');
    await me(t4).expect(401);
    const d = ip();
    await http()
      .post('/api/v1/auth/logout-all')
      .set(bearer(t2))
      .set('X-Forwarded-For', d)
      .expect(200);
    expect((await last(d)).event).toBe('logout_all');

    const reset = randomBytes(16).toString('hex');
    await db.insert(password_reset_tokens).values({
      email: u.email!,
      token: await hashPassword(reset),
      created_at: new Date(),
    });
    const e = ip();
    await http()
      .post('/api/v1/auth/password/reset')
      .set('X-Forwarded-For', e)
      .send({
        email: u.email,
        token: reset,
        password: 'Resetpassword-1',
        password_confirmation: 'Resetpassword-1',
      })
      .expect(200);
    expect(await last(e)).toMatchObject({
      event: 'password_reset',
      user_id: u.id,
    });
    function me(t: string) {
      return http().get('/api/v1/auth/me').set(bearer(t));
    }
  });

  it('never fails a login when recording fails', async () => {
    const u = await mk('safe');
    const spy = jest.spyOn(db, 'insert').mockImplementationOnce(() => {
      throw new Error('db down');
    });
    await expect(
      audit.record(
        { result: 'success', userId: u.id },
        { ip: null, userAgent: '', referer: null },
      ),
    ).resolves.toBeUndefined();
    spy.mockRestore();
  });

  describe('dashboard', () => {
    let day: string;
    const badIp = `10.88.200.${Math.floor(Math.random() * 200) + 1}`;
    let target: bigint;
    beforeAll(async () => {
      const t = await mk('target', 'student');
      target = t.id;
      const now = new Date();
      day = new Date(now.getTime() + 19_800_000).toISOString().slice(0, 10);
      await db.insert(login_events).values(
        Array.from({ length: 6 }, () => ({
          user_id: t.id,
          role: 'student',
          school_id: school,
          event: 'login',
          method: 'password',
          app: 'web',
          result: 'failed',
          ip: badIp,
          created_at: now,
        })),
      );
    });

    it('counts attempts for a school, with suspicious accounts and IPs, by-day zeros and breakdowns', async () => {
      const res = await http()
        .get(`${ACT}/dashboard?school=${school}`)
        .set(bearer(T.super_admin))
        .expect(200);
      const d = res.body.data;
      expect(d.range.to).toBe(day);
      expect(d.by_day).toHaveLength(7);
      expect(d.by_day.at(-1).date).toBe(day);
      expect(d.by_day[0]).toEqual({
        date: d.range.from,
        success: expect.any(Number),
        failed: expect.any(Number),
        rate_limited: expect.any(Number),
      });
      const t = d.totals;
      expect(t.attempts).toBe(
        t.success + t.failed + t.rate_limited + t.blocked,
      );
      expect(t.success).toBeGreaterThanOrEqual(3);
      expect(t.failed).toBeGreaterThanOrEqual(6);
      expect(t.blocked).toBeGreaterThanOrEqual(1);
      expect(t.success_rate).toBeCloseTo(t.success / t.attempts, 5);
      expect(t.unique_users).toBeGreaterThanOrEqual(2);
      expect(t.active_sessions).toBeGreaterThanOrEqual(0);
      const acct = d.suspicious.accounts.find(
        (a: { user: { id: number } | null }) => a.user?.id === Number(target),
      );
      expect(acct).toMatchObject({ failures: 6, ips: [badIp] });
      expect(acct.user.email).toBe(email('target'));
      expect(d.suspicious.ips[0]).toMatchObject({
        ip: badIp,
        failures: 6,
        accounts: 1,
      });
      expect(d.by_method[0]).toHaveProperty('method');
      expect(d.by_role.map((r: { role: string }) => r.role)).toContain(
        'student',
      );
      expect(d.by_app.length).toBeGreaterThan(0);
      expect(d.recent.length).toBeGreaterThan(0);
      expect(d.recent[0]).toEqual({
        user: expect.objectContaining({
          id: expect.any(Number),
          role: expect.any(String),
        }),
        school: { id: Number(school), name: `LoginAct ${tag}` },
        method: expect.any(String),
        app: expect.anything(),
        device: expect.anything(),
        ip: expect.any(String),
        created_at: expect.any(String),
      });
      // Filters narrow the figures.
      const narrow = await http()
        .get(`${ACT}/dashboard?school=${school}&role=student&app=web`)
        .set(bearer(T.super_admin))
        .expect(200);
      expect(narrow.body.data.totals.attempts).toBeLessThan(t.attempts);
      const one = await http()
        .get(`${ACT}/dashboard?school=${school}&from=${day}&to=${day}`)
        .set(bearer(T.super_admin))
        .expect(200);
      expect(one.body.data.by_day).toHaveLength(1);
    });

    it('validates the range', async () => {
      for (const q of [
        'from=2026-13-01',
        'from=2026-01-01&to=2027-06-01',
        'from=2026-02-02&to=2026-02-01',
        'app=tv',
      ])
        await http()
          .get(`${ACT}/dashboard?${q}`)
          .set(bearer(T.super_admin))
          .expect(422);
    });

    it('lists events with filters and pagination, and exports a formula-safe CSV', async () => {
      const list = await http()
        .get(`${ACT}/events?school=${school}&result=failed&per_page=2`)
        .set(bearer(T.super_admin))
        .expect(200);
      expect(list.body.data).toHaveLength(2);
      expect(list.body.meta.total).toBeGreaterThanOrEqual(6);
      expect(list.body.data[0]).toMatchObject({
        result: 'failed',
        school: { id: Number(school) },
        user: { role: 'student' },
      });
      const ids = list.body.data.map((r: { id: number }) => r.id);
      expect(ids[0]).toBeGreaterThan(ids[1]);
      const byIp = await http()
        .get(`${ACT}/events?q=${badIp}&per_page=100`)
        .set(bearer(T.super_admin))
        .expect(200);
      expect(byIp.body.meta.total).toBe(6);
      const byUser = await http()
        .get(
          `${ACT}/events?user=${target}&event=login&method=password&app=web&role=student`,
        )
        .set(bearer(T.super_admin))
        .expect(200);
      expect(byUser.body.meta.total).toBe(6);
      const byName = await http()
        .get(
          `${ACT}/events?q=${encodeURIComponent(`LA target`)}&user=${target}`,
        )
        .set(bearer(T.super_admin))
        .expect(200);
      expect(byName.body.meta.total).toBe(6);
      const none = await http()
        .get(`${ACT}/events?user=${target}&from=2020-01-01&to=2020-01-02`)
        .set(bearer(T.super_admin))
        .expect(200);
      expect(none.body.meta.total).toBe(0);

      // A formula-looking name stays inert in the CSV.
      await db
        .update(users)
        .set({ name: '=HYPERLINK("x")' })
        .where(eq(users.id, target));
      const csv = await http()
        .get(`${ACT}/events.csv?user=${target}`)
        .set(bearer(T.super_admin))
        .expect(200);
      expect(csv.headers['content-type']).toMatch(/text\/csv/);
      const lines = csv.text.trim().split('\n');
      expect(lines[0]).toMatch(/^"Time \(UTC\)",Event,Result/);
      expect(lines).toHaveLength(7);
      expect(lines[1]).toContain(`"'=HYPERLINK(""x"")"`);
      expect(lines[1]).not.toMatch(/,=HYPERLINK/);
    });

    it('is for super_admin only', async () => {
      for (const who of ['accounts', 'sales', 'admin', 'cms_manager']) {
        for (const url of [
          `${ACT}/dashboard`,
          `${ACT}/events`,
          `${ACT}/events.csv`,
          '/api/v1/super/audit-logs',
          '/api/v1/super/audit-logs/actions',
          '/api/v1/super/audit-logs/export.csv',
        ])
          await http().get(url).set(bearer(T[who])).expect(403);
      }
      await http().get(`${ACT}/dashboard`).expect(401);
    });
  });

  describe('audit log', () => {
    const AUD = '/api/v1/super/audit-logs';
    let actor: bigint;
    beforeAll(async () => {
      actor = ids[0];
      const now = new Date();
      await db.insert(audit_logs).values([
        {
          user_id: actor,
          school_id: school,
          action: `e2e.${tag}.updated`,
          subject_type: 'App\\Models\\User',
          subject_id: 5n,
          changes: JSON.stringify({
            name: 'x',
            api_key: 'sk_live_abc',
            nested: { password: 'p', ok: 1 },
          }),
          ip_address: '10.88.250.1',
          user_agent: 'e2e',
          created_at: now,
        },
        {
          user_id: actor,
          action: `e2e.${tag}.other`,
          ip_address: '10.88.250.2',
          created_at: new Date(now.getTime() - 1000),
        },
      ]);
    });

    it('lists newest first with names, parsed changes (secrets hidden) and filters', async () => {
      const res = await http()
        .get(`${AUD}?user=${actor}&per_page=10`)
        .set(bearer(T.super_admin))
        .expect(200);
      expect(res.body.meta.total).toBe(2);
      const [a, b] = res.body.data;
      expect(a).toMatchObject({
        action: `e2e.${tag}.updated`,
        subject_type: 'App\\Models\\User',
        subject_id: 5,
        user: { id: Number(actor), name: 'LA super_admin' },
        school: { id: Number(school) },
        ip_address: '10.88.250.1',
        user_agent: 'e2e',
        changes: {
          name: 'x',
          api_key: '[hidden]',
          nested: { password: '[hidden]', ok: 1 },
        },
      });
      expect(b.changes).toBeNull();
      const one = await http()
        .get(`${AUD}?action=e2e.${tag}.other`)
        .set(bearer(T.super_admin))
        .expect(200);
      expect(one.body.meta.total).toBe(1);
      const bySchool = await http()
        .get(`${AUD}?school=${school}&q=10.88.250.1`)
        .set(bearer(T.super_admin))
        .expect(200);
      expect(bySchool.body.meta.total).toBe(1);
      const q = await http()
        .get(`${AUD}?q=${encodeURIComponent('LA super_admin')}&user=${actor}`)
        .set(bearer(T.super_admin))
        .expect(200);
      expect(q.body.meta.total).toBe(2);
      const dated = await http()
        .get(`${AUD}?user=${actor}&to=2020-01-01`)
        .set(bearer(T.super_admin))
        .expect(200);
      expect(dated.body.meta.total).toBe(0);
    });

    it('lists the distinct actions and exports a CSV', async () => {
      const actions = await http()
        .get(`${AUD}/actions`)
        .set(bearer(T.super_admin))
        .expect(200);
      expect(actions.body.data).toEqual(
        expect.arrayContaining([`e2e.${tag}.updated`, `e2e.${tag}.other`]),
      );
      expect(new Set(actions.body.data).size).toBe(actions.body.data.length);
      const csv = await http()
        .get(`${AUD}/export.csv?user=${actor}`)
        .set(bearer(T.super_admin))
        .expect(200);
      expect(csv.text).not.toContain('sk_live_abc');
      expect(csv.text.trim().split('\n')).toHaveLength(3);
    });
  });

  it('purges events older than 180 days and keeps newer ones', async () => {
    const u = await mk('purge');
    const old = new Date(Date.now() - 181 * 86_400_000);
    const fresh = new Date(Date.now() - 179 * 86_400_000);
    await db.insert(login_events).values([
      { user_id: u.id, event: 'login', result: 'success', created_at: old },
      { user_id: u.id, event: 'login', result: 'success', created_at: fresh },
    ]);
    // Other agents' old rows may go with it: the purge is global by design.
    expect(await audit.purge()).toBeGreaterThanOrEqual(1);
    const left = await events(eq(login_events.user_id, u.id));
    expect(left).toHaveLength(1);
    expect(left[0].created_at.getTime()).toBeGreaterThan(old.getTime());
    expect(
      await db.$count(
        login_events,
        and(eq(login_events.user_id, u.id), lt(login_events.created_at, old)),
      ),
    ).toBe(0);
  });
});
