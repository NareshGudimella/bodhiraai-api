import { Inject, Injectable, Logger } from '@nestjs/common';
import { randomInt } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { hashPassword, verifyPassword } from '../auth/password';
import { maskEmail, maskPhone } from '../auth/student-invite.service';
import { userResource } from '../auth/user.resource';
import { RateLimiter } from '../common/rate-limiter';
import { ApiException, ValidationFailed } from '../common/http/api.exception';
import { laravelValidate } from '../common/http/laravel-validator';
import { isDevelopment } from '../config/env';
import { DB, type Db } from '../db/db';
import { users as usersTable, verification_codes } from '../db/schema';
import type { users } from '../db/types';
import { CmWhatsappClient } from '../integrations/cm-whatsapp.client';
import { templateParams } from '../integrations/whatsapp-templates';
import { MailService } from '../mail/mail.service';

type Channel = 'email' | 'phone';

const TTL_S = 600;
const MAX_ATTEMPTS = 5;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const COPY = {
  email: {
    column: 'email',
    verified: 'email_verified_at',
    missing: 'Add an email address to your profile first.',
    already: 'Your email is already verified.',
    sent: 'Verification code sent.',
    done: 'Email verified.',
  },
  phone: {
    column: 'phone',
    verified: 'phone_verified_at',
    missing: 'Add a phone number to your profile first.',
    already: 'Your phone number is already verified.',
    sent: 'Verification code sent on WhatsApp.',
    done: 'Phone number verified.',
  },
} as const;

const expired = () =>
  new ApiException('The given data was invalid.', 422, 'code_expired', {
    code: ['The code has expired. Request a new one.'],
  });
const invalid = () =>
  new ApiException('The given data was invalid.', 422, 'code_invalid', {
    code: ['The code is incorrect.'],
  });

/**
 * not in legacy (2026-12-06): optional email and phone verification (the owner asked
 * for them to be verified separately, the phone code going out on WhatsApp). Nothing is
 * blocked for an unverified user.
 */
@Injectable()
export class ContactVerificationService {
  private readonly logger = new Logger('ContactVerification');

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly mail: MailService,
    private readonly whatsapp: CmWhatsappClient,
    private readonly limiter: RateLimiter,
  ) {}

  /** `signup`: the stepped sign-up's code (also to sign back in to an unfinished sign-up, so a verified contact gets one too). */
  async send(user: users, channel: Channel, opts: { signup?: boolean } = {}) {
    const c = COPY[channel];
    const target = user[c.column];
    if (!target) throw ValidationFailed.field(c.column, c.missing);
    if (user[c.verified] && !opts.signup)
      throw new ApiException(c.already, 422, 'already_verified');
    // Checked before the limits are counted, like the OTP routes: a disabled feature touches no state.
    const cfg = channel === 'phone' ? await this.whatsapp.active() : null;
    const template = cfg?.verify_template || null;
    if (channel === 'phone' && !(cfg && template))
      throw new ApiException(
        'Phone verification is not available right now.',
        503,
        'whatsapp_unavailable',
      );
    const key = `${user.id}:${channel}`;
    await this.limiter.hit('verify-send-minute', key, 1, MINUTE);
    await this.limiter.hit('verify-send-hour', key, 5, HOUR);
    await this.limiter.hit('verify-send-day', key, 10, DAY);

    const code = String(randomInt(100000, 1000000));
    const now = new Date();
    const values = {
      user_id: user.id,
      channel,
      target,
      code_hash: await hashPassword(code),
      attempts: 0,
      expires_at: new Date(now.getTime() + TTL_S * 1000),
      created_at: now,
    };
    await this.db
      .insert(verification_codes)
      .values(values)
      .onConflictDoUpdate({
        target: [verification_codes.user_id, verification_codes.channel],
        set: values,
      });
    try {
      if (channel === 'email')
        await this.mail.send(emailMessage(user, target, code, opts.signup));
      else
        await this.whatsapp.sendTemplate(
          cfg!,
          target,
          template!,
          templateParams('verify_template', [code]),
          undefined,
          [code], // Meta: an authentication template's copy-code button carries the code too
        );
    } catch (e) {
      // The code was never delivered: it is not left usable.
      await this.db
        .delete(verification_codes)
        .where(
          and(
            eq(verification_codes.user_id, user.id),
            eq(verification_codes.channel, channel),
          ),
        );
      this.logger.error(
        `${channel} verification send failed for user ${user.id}: ${e instanceof Error ? e.message : String(e)}`,
      );
      throw new ApiException(
        `We could not send the code${channel === 'phone' ? ' on WhatsApp' : ''}. Try again later.`,
        502,
        'send_failed',
      );
    }
    return {
      sent_to: channel === 'email' ? maskEmail(target) : maskPhone(target),
      expires_in: TTL_S,
      ...(channel === 'phone' && { channel: 'whatsapp' }),
      ...(isDevelopment() && { code }),
    };
  }

  /** Returns the updated user resource. */
  async confirm(user: users, channel: Channel, body: unknown) {
    const c = COPY[channel];
    const { code } = (await laravelValidate(this.db, body, {
      code: ['required', 'string', 'max:20'],
    })) as { code: string };
    if (!/^[0-9]{6}$/.test(code))
      throw ValidationFailed.field('code', 'The code must be 6 digits.');

    const row = await this.db.query.verification_codes.findFirst({
      where: and(
        eq(verification_codes.user_id, user.id),
        eq(verification_codes.channel, channel),
      ),
    });
    const drop = () =>
      this.db
        .delete(verification_codes)
        .where(eq(verification_codes.id, row!.id));
    if (!row) throw expired();
    if (
      row.expires_at.getTime() <= Date.now() ||
      row.target.toLowerCase() !== (user[c.column] ?? '').toLowerCase()
    ) {
      await drop();
      throw expired();
    }
    // Counted before the check, so parallel guesses each use an attempt.
    const [{ attempts }] = await this.db
      .update(verification_codes)
      .set({ attempts: sql`${verification_codes.attempts} + 1` })
      .where(eq(verification_codes.id, row.id))
      .returning({ attempts: verification_codes.attempts });
    if (attempts > MAX_ATTEMPTS) {
      await drop();
      throw expired();
    }
    if (!(await verifyPassword(code, row.code_hash))) {
      if (attempts >= MAX_ATTEMPTS) {
        await drop();
        throw expired();
      }
      throw invalid();
    }
    // Single use: only the request that deletes the row verifies.
    const gone = await this.db
      .delete(verification_codes)
      .where(eq(verification_codes.id, row.id))
      .returning({ id: verification_codes.id });
    if (!gone.length) throw expired();
    const now = new Date();
    await this.db
      .update(usersTable)
      .set({ [c.verified]: now, updated_at: now })
      .where(eq(usersTable.id, user.id));
    const updated = await this.db.query.users.findFirst({
      where: eq(usersTable.id, user.id),
      with: { schools: true },
    });
    return { user: userResource(updated!), message: c.done };
  }
}

function emailMessage(user: users, to: string, code: string, signup = false) {
  return {
    to: { address: to, name: user.name || undefined },
    subject: `Your Bodhira.ai verification code: ${code}`,
    text: [
      user.name ? `Hello ${user.name},` : 'Hello,',
      '',
      'Your Bodhira.ai verification code is:',
      '',
      code,
      '',
      signup
        ? 'This code is valid for 10 minutes. Enter it in the Bodhira.ai sign-up screen to continue.'
        : 'This code is valid for 10 minutes. Enter it in your account settings to verify your email address.',
      '',
      "If you didn't request this code, you can ignore this email. Your account is safe.",
      '',
      'For your security, never share this code with anyone. Bodhira.ai staff will never ask you for it.',
      '',
      'Thanks,',
      'Team Bodhira.ai',
    ].join('\n'),
  };
}
