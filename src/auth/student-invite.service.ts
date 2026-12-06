import { NEW_PASSWORD_RULES } from '../common/http/rules';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { and, eq, gt, isNull } from 'drizzle-orm';
import { ApiException } from '../common/http/api.exception';
import { iso8601 } from '../common/http/laravel';
import { laravelValidate } from '../common/http/laravel-validator';
import { DB, type Db } from '../db/db';
import { schools, student_invites, users as usersTable } from '../db/schema';
import type { users } from '../db/types';
import { CmWhatsappClient } from '../integrations/cm-whatsapp.client';
import { MailService } from '../mail/mail.service';
import { schoolBranding } from '../common/branding';
import { AuthService } from './auth.service';
import { hashPassword } from './password';
import { RateLimiter } from '../common/rate-limiter';

const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');
const INVITE_DAYS = 7;
const webUrl = () =>
  (process.env.WEB_URL ?? 'http://localhost:3000').replace(/\/$/, '');

/** The institute's app link (…/get-app/<slug>), else the site's /get-app. */
const appUrl = (loginUrl: string | null) =>
  loginUrl
    ? loginUrl.replace(/\/login\/([^/]+)$/, '/get-app/$1')
    : `${(process.env.WEB_URL ?? 'http://localhost:3000').replace(/\/$/, '')}/get-app`;

/** `ra***@gmail.com`: enough to recognise the address, not to read it. */
export const maskEmail = (e: string | null) =>
  e ? e.replace(/^(.{1,2}).*(@.*)$/, '$1***$2') : null;
/** `******3210`. */
export const maskPhone = (p: string | null) =>
  p ? `${'*'.repeat(Math.max(0, p.length - 4))}${p.slice(-4)}` : null;

export const inviteInvalid = () =>
  new ApiException(
    'This invite link is invalid or has expired. Ask your school to send a new one.',
    422,
    'invite_invalid',
  );

export interface InviteOut {
  url: string;
  expires_at: string | null;
  /** Delivery was started on that channel (it runs in the background; failures are logged). */
  sent: { email: boolean; whatsapp: boolean };
  /** not in legacy (2026-12-05): the institute's own sign-in page, when it turned branding on. */
  login_url: string | null;
}

/**
 * not in legacy (2026-12-05): the invite an admin-added student opens to set a password.
 * Only the sha256 of the token is stored; a new invite revokes the previous one.
 */
@Injectable()
export class StudentInviteService {
  private readonly logger = new Logger('StudentInvite');

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly mail: MailService,
    private readonly whatsapp: CmWhatsappClient,
    private readonly auth: AuthService,
    private readonly limiter: RateLimiter,
  ) {}

  /**
   * Revokes the live invite, creates a new one and starts delivery (never awaited).
   * `notify` false: a new link for the admin to share, with no email or WhatsApp.
   */
  async issue(actor: users, student: users, notify = true): Promise<InviteOut> {
    const now = new Date();
    const token = randomBytes(32).toString('base64url');
    const expires = new Date(now.getTime() + INVITE_DAYS * 86_400_000);
    const [invite] = await this.db.transaction(async (tx) => {
      await tx
        .update(student_invites)
        .set({ revoked_at: now })
        .where(
          and(
            eq(student_invites.user_id, student.id),
            isNull(student_invites.used_at),
            isNull(student_invites.revoked_at),
          ),
        );
      return tx
        .insert(student_invites)
        .values({
          user_id: student.id,
          token_hash: sha256(token),
          expires_at: expires,
          created_by: actor.id,
          created_at: now,
        })
        .returning();
    });
    const url = `${webUrl()}/invite/${token}`;
    const cfg = notify && student.phone ? await this.whatsapp.active() : null;
    const template = cfg?.invite_template || null;
    const school = student.school_id
      ? await this.db.query.schools.findFirst({
          where: eq(schools.id, student.school_id),
        })
      : null;
    const schoolName = school?.name ?? 'Bodhira AI';
    const loginUrl = schoolBranding(school)?.login_url ?? null;
    const sent = {
      email: notify && !!student.email,
      whatsapp: !!(cfg && template),
    };
    if (sent.email || sent.whatsapp)
      void this.deliver(
        invite.id,
        student,
        schoolName,
        url,
        sent,
        loginUrl,
        cfg,
        template,
      );
    return { url, expires_at: iso8601(expires), sent, login_url: loginUrl };
  }

  /** The sign-in link of the actor's institute (null while its branding is off). */
  async loginUrl(actor: users) {
    const school = actor.school_id
      ? await this.db.query.schools.findFirst({
          where: eq(schools.id, actor.school_id),
        })
      : null;
    return schoolBranding(school)?.login_url ?? null;
  }

  private async deliver(
    inviteId: bigint,
    s: users,
    school: string,
    url: string,
    sent: InviteOut['sent'],
    loginUrl: string | null,
    cfg: Awaited<ReturnType<CmWhatsappClient['active']>>,
    template: string | null,
  ) {
    const mark = (col: 'sent_email_at' | 'sent_whatsapp_at') =>
      this.db
        .update(student_invites)
        .set({ [col]: new Date() })
        .where(eq(student_invites.id, inviteId));
    if (sent.email && s.email)
      await this.mail
        .send({
          to: { address: s.email, name: s.name },
          subject: `You're invited to Bodhira AI · ${school}`,
          text: [
            `Hi ${s.name},`,
            '',
            `${school} has invited you to Bodhira AI. Open the link below to set your password and get started.`,
            '',
            `Accept invite: ${url}`,
            '',
            `This link expires in ${INVITE_DAYS} days.`,
            ...(loginUrl ? ['', `Next time, sign in at ${loginUrl}`] : []),
            // not in legacy (2026-12-06): the install link (phones go to their store).
            '',
            `Get the app: ${appUrl(loginUrl)}`,
          ].join('\n'),
        })
        .then(() => mark('sent_email_at'))
        .catch((e: unknown) =>
          this.logger.error(
            `Invite email failed for user ${s.id}: ${e instanceof Error ? e.message : String(e)}`,
          ),
        );
    if (sent.whatsapp && cfg && template && s.phone)
      await this.whatsapp
        .sendTemplate(cfg, s.phone, template, [
          s.name,
          school,
          url,
          // not in legacy (2026-12-06): only when the approved template has {{4}}.
          ...(cfg.invite_app_link ? [appUrl(loginUrl)] : []),
        ])
        .then(() => mark('sent_whatsapp_at'))
        .catch((e: unknown) =>
          this.logger.error(
            `Invite WhatsApp failed for user ${s.id}: ${e instanceof Error ? e.message : String(e)}`,
          ),
        );
  }

  /** The invite's live row with its student, or null (unknown, expired, used, revoked, or student no longer invited). */
  private async find(token: unknown) {
    if (typeof token !== 'string' || !token || token.length > 200) return null;
    const [row] = await this.db
      .select({
        invite: student_invites.id,
        user: usersTable,
        school: schools.name,
        schoolRow: schools,
        expires_at: student_invites.expires_at,
      })
      .from(student_invites)
      .innerJoin(usersTable, eq(usersTable.id, student_invites.user_id))
      .leftJoin(schools, eq(schools.id, usersTable.school_id))
      .where(
        and(
          eq(student_invites.token_hash, sha256(token)),
          isNull(student_invites.used_at),
          isNull(student_invites.revoked_at),
          gt(student_invites.expires_at, new Date()),
          eq(usersTable.status, 'invited'),
        ),
      );
    return row ?? null;
  }

  private async limit(token: unknown) {
    if (typeof token === 'string' && token)
      await this.limiter.hit('invite-token', sha256(token), 20, 15 * 60_000);
  }

  async peek(body: unknown) {
    const token = (body as { token?: unknown } | null)?.token;
    await this.limit(token);
    const row = await this.find(token);
    if (!row) throw inviteInvalid();
    return {
      name: row.user.name,
      school: row.school,
      branding: schoolBranding(row.schoolRow), // not in legacy (2026-12-05): the school's white-label look
      email_masked: maskEmail(row.user.email),
      phone_masked: maskPhone(row.user.phone),
      expires_at: iso8601(row.expires_at),
    };
  }

  /** Sets the password and activates the student; the session is what POST /auth/login returns. */
  async accept(body: unknown) {
    const data = await laravelValidate(this.db, body, {
      token: ['required', 'string', 'max:200'],
      password: ['required', 'string', ...NEW_PASSWORD_RULES, 'confirmed'],
      device: ['nullable', 'string', 'max:60'],
    });
    await this.limit(data.token);
    const row = await this.find(data.token);
    if (!row) throw inviteInvalid();
    const password = await hashPassword(data.password as string);
    const now = new Date();
    const user = await this.db.transaction(async (tx) => {
      // Single use: only the request that sets used_at gets the session.
      const [used] = await tx
        .update(student_invites)
        .set({ used_at: now })
        .where(
          and(
            eq(student_invites.id, row.invite),
            isNull(student_invites.used_at),
            isNull(student_invites.revoked_at),
            gt(student_invites.expires_at, now),
          ),
        )
        .returning({ id: student_invites.id });
      if (!used) return null;
      const [u] = await tx
        .update(usersTable)
        .set({
          password,
          status: 'active',
          ...(row.user.email && { email_verified_at: now }),
          updated_at: now,
        })
        .where(
          and(eq(usersTable.id, row.user.id), eq(usersTable.status, 'invited')),
        )
        .returning();
      return u ?? null;
    });
    if (!user) throw inviteInvalid();
    return this.auth.loginSession(user, data.device as string | undefined);
  }
}
