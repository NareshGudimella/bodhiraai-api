import { Inject, Injectable } from '@nestjs/common';
import { and, eq, ne } from 'drizzle-orm';
import { AuthService } from '../auth/auth.service';
import { hashPassword } from '../auth/password';
import { userResource } from '../auth/user.resource';
import { SignupModeService } from '../billing/signup-mode.service';
import {
  resolveIndividualPlan,
  startTrial,
  startUnpaid,
} from '../billing/trial';
import { directSchoolId } from '../common/direct-school';
import { toModel } from '../common/http/eloquent';
import { ApiException, ValidationFailed } from '../common/http/api.exception';
import { laravelValidate } from '../common/http/laravel-validator';
import {
  NEW_PASSWORD_RULES,
  PHONE_FORMAT,
  normalizePhone,
} from '../common/http/rules';
import { referralCode } from '../common/referral';
import { Role } from '../common/roles';
import { DB, type Db } from '../db/db';
import { asc } from '../db/helpers';
import { plans, syllabi, users as usersTable } from '../db/schema';
import type { users } from '../db/types';
import { NoticeMail } from '../mail/notice-mail.service';
import { ContactVerificationService } from './contact-verification.service';
import { PROFILE_RULES, dobValue } from './account.controller';

/**
 * not in legacy (2026-12-06): the stepped self sign-up, the same for the web and the app.
 * The account exists from step 1 and `users.signup_step` holds the step still to do, so a
 * user who leaves comes back to it: by the code again (steps before the password, or any
 * time), or by password once set. Steps, in order:
 */
export const SIGNUP_STEPS = [
  'verify', // 2: the code sent to the email (or on WhatsApp to the phone) given in step 1
  'contact', // 3: the other contact, optional; verified when given
  'password', // 4
  'profile', // 5: name, board and grade (photo through /me/profile)
  'details', // 6: date of birth and gender, optional
  'plan', // 7: the free trial, or a paid plan (checkout)
] as const;
export type SignupStep = (typeof SIGNUP_STEPS)[number];
type Channel = 'email' | 'phone';

const nextStep = (step: SignupStep): SignupStep | null =>
  SIGNUP_STEPS[SIGNUP_STEPS.indexOf(step) + 1] ?? null;

const CONTACT_RULES = {
  email: ['nullable', 'required_without:phone', 'email', 'max:160'],
  phone: ['nullable', 'required_without:email', 'string', 'max:20'],
};

@Injectable()
export class SignupService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly auth: AuthService,
    private readonly codes: ContactVerificationService,
    private readonly notices: NoticeMail,
    private readonly signupMode: SignupModeService,
  ) {}

  /** Step 1: an email or a phone; creates the account (or finds an unfinished one) and sends the code. */
  async start(body: unknown) {
    const { channel, value } = await this.contact(body);
    let user = await this.byContact(channel, value);
    if (user && user.signup_step === null)
      throw new ApiException(
        'The given data was invalid.',
        422,
        'already_registered',
        {
          [channel]: [
            `This ${channel === 'email' ? 'email' : 'phone number'} is already registered. Sign in instead.`,
          ],
        },
      );
    if (!user) {
      const now = new Date();
      [user] = await this.db
        .insert(usersTable)
        .values({
          name: '',
          [channel]: value,
          role: Role.Student,
          school_id: await directSchoolId(this.db),
          status: 'active',
          signup_step: 'verify',
          referral_code: referralCode(
            (body as Record<string, unknown>)?.referral_code,
          ),
          created_at: now,
          updated_at: now,
        })
        .returning();
    }
    return {
      ...(await this.codes.send(user, channel, { signup: true })),
      channel: channel === 'email' ? 'email' : 'whatsapp',
      step: user.signup_step,
    };
  }

  /** Step 2 (and signing back in to an unfinished sign-up): the code, then a session. */
  async verify(body: unknown, device?: string) {
    const { channel, value } = await this.contact(body);
    const user = await this.byContact(channel, value);
    if (!user || user.signup_step === null)
      throw new ApiException(
        'The given data was invalid.',
        422,
        'code_expired',
        {
          code: ['The code has expired. Request a new one.'],
        },
      );
    await this.codes.confirm(user, channel, body);
    if (user.signup_step === 'verify') await this.advance(user, 'verify');
    const fresh = await this.find(user.id);
    return this.auth.loginSession(fresh, device);
  }

  /** Where the signed-in user is, with what each step needs. */
  async show(user: users) {
    const step = this.current(user);
    const [options, individual] = await Promise.all([
      this.auth.studentSignupOptions(null, null),
      this.db.query.plans.findMany({
        where: and(eq(plans.is_active, true), eq(plans.audience, 'individual')),
        orderBy: [asc(plans.sort_order), asc(plans.id)],
      }),
    ]);
    return {
      step,
      steps: SIGNUP_STEPS,
      // Step 3 asks for whichever contact step 1 didn't give.
      contact_channel: user.email && user.email_verified_at ? 'phone' : 'email',
      email: user.email,
      phone: user.phone,
      email_verified: !!user.email_verified_at,
      phone_verified: !!user.phone_verified_at,
      name: user.name,
      syllabus_id: user.syllabus_id === null ? null : Number(user.syllabus_id),
      syllabi: options.syllabi,
      plans: individual.map((p) => toModel('plans', p)),
      // `trial` or `direct` (the PMS switch): step 7 offers no free trial in direct mode.
      signup_mode: options.signup_mode,
    };
  }

  /** Step 3: the other contact; its code goes out at once. */
  async contactSend(user: users, body: unknown) {
    this.at(user, 'contact');
    const { channel, value } = await this.contact(body);
    if (
      user[channel] &&
      (channel === 'email' ? user.email_verified_at : user.phone_verified_at)
    )
      throw ValidationFailed.field(
        channel,
        'This was verified in step 2. Add the other one.',
      );
    const taken = await this.db.query.users.findFirst({
      where: and(eq(usersTable[channel], value), ne(usersTable.id, user.id)),
      columns: { id: true, signup_step: true },
    });
    if (taken) {
      // An abandoned sign-up that never got past its code doesn't hold the contact.
      if (taken.signup_step === 'verify')
        await this.db.delete(usersTable).where(eq(usersTable.id, taken.id));
      else
        throw ValidationFailed.field(
          channel,
          `The ${channel === 'email' ? 'email' : 'phone'} has already been taken.`,
        );
    }
    await this.db
      .update(usersTable)
      .set({ [channel]: value, updated_at: new Date() })
      .where(eq(usersTable.id, user.id));
    return this.codes.send(await this.find(user.id), channel, { signup: true });
  }

  async contactVerify(user: users, body: unknown) {
    this.at(user, 'contact');
    const channel: Channel = user.email_verified_at ? 'phone' : 'email';
    await this.codes.confirm(user, channel, body);
    return this.advance(user, 'contact');
  }

  /** Step 3 skipped: an unverified other contact isn't kept. */
  async contactSkip(user: users) {
    this.at(user, 'contact');
    const clear = {
      ...(!user.email_verified_at && user.email && { email: null }),
      ...(!user.phone_verified_at && user.phone && { phone: null }),
    };
    if (Object.keys(clear).length)
      await this.db
        .update(usersTable)
        .set(clear)
        .where(eq(usersTable.id, user.id));
    return this.advance(user, 'contact');
  }

  async password(user: users, body: unknown) {
    this.at(user, 'password');
    const data = await laravelValidate(this.db, body, {
      password: ['required', 'string', ...NEW_PASSWORD_RULES, 'confirmed'],
    });
    await this.db
      .update(usersTable)
      .set({ password: await hashPassword(data.password as string) })
      .where(eq(usersTable.id, user.id));
    return this.advance(user, 'password');
  }

  /** Step 5: name, board and grade (a syllabus is one board's grade). */
  async profile(user: users, body: unknown) {
    this.at(user, 'profile');
    const data = await laravelValidate(this.db, body, {
      name: PROFILE_RULES.name,
      syllabus_id: ['required', 'exists:syllabi,id'],
    });
    const syllabus = await this.db.query.syllabi.findFirst({
      where: and(
        eq(syllabi.id, BigInt(String(data.syllabus_id))),
        eq(syllabi.is_active, true),
      ),
    });
    if (!syllabus)
      throw ValidationFailed.field(
        'syllabus_id',
        'The selected syllabus id is invalid.',
      );
    await this.db
      .update(usersTable)
      .set({
        name: data.name as string,
        syllabus_id: syllabus.id,
        grade: syllabus.grade,
      })
      .where(eq(usersTable.id, user.id));
    return this.advance(user, 'profile');
  }

  /** Step 6: optional; an empty body skips it. */
  async details(user: users, body: unknown) {
    this.at(user, 'details');
    const data = await laravelValidate(this.db, body ?? {}, {
      dob: PROFILE_RULES.dob,
      gender: PROFILE_RULES.gender,
    });
    const set = {
      ...('dob' in data && { dob: dobValue(data.dob) }),
      ...('gender' in data && { gender: data.gender as string | null }),
    };
    if (Object.keys(set).length)
      await this.db
        .update(usersTable)
        .set(set)
        .where(eq(usersTable.id, user.id));
    return this.advance(user, 'details');
  }

  /**
   * Step 7: the trial of the chosen plan (or the default); a paid plan goes on to checkout.
   * In the PMS's direct-payment mode there is no trial (a free plan keeps its own): access
   * starts once paid, and without a plan the student picks one on the paywall.
   */
  async plan(user: users, body: unknown) {
    this.at(user, 'plan');
    const data = await laravelValidate(this.db, body ?? {}, {
      plan_key: ['nullable', 'string', 'max:50', 'exists:plans,key'],
      cycle: ['nullable', 'in:monthly,yearly'],
    });
    const plan = await resolveIndividualPlan(this.db, data.plan_key ?? null);
    const cycle = (data.cycle as string | null | undefined) ?? 'monthly';
    const paid = !!plan && (plan.monthly_price > 0 || plan.yearly_price > 0);
    const direct =
      (!plan || paid) && (await this.signupMode.mode()) === 'direct';
    const { sub, trialDays } = await this.db.transaction(async (tx) => {
      // Only the request that moves the step on starts a trial (a double tap doesn't make two).
      const moved = await tx
        .update(usersTable)
        .set({ signup_step: null, updated_at: new Date() })
        .where(
          and(eq(usersTable.id, user.id), eq(usersTable.signup_step, 'plan')),
        )
        .returning({ id: usersTable.id });
      if (!moved.length) throw wrongStep(null);
      if (direct)
        return {
          sub: await startUnpaid(tx, user.id, plan, cycle),
          trialDays: 0,
        };
      return startTrial(tx, user.id, plan, cycle);
    });
    const fresh = await this.find(user.id);
    void this.notices.welcome(fresh);
    return {
      result: {
        user: userResource(fresh),
        checkout: paid
          ? {
              subscription_id: Number(sub.id),
              subscription_public_id: sub.public_id,
              cycle,
            }
          : null,
      },
      message: !direct
        ? `Welcome to Bodhira! Your ${trialDays}-day free trial has started.`
        : plan
          ? `Welcome to Bodhira! Complete your payment to start ${plan.name}.`
          : 'Welcome to Bodhira! Choose a plan to get started.',
    };
  }

  // --- helpers

  /** Exactly one of email / phone (a phone typed with +91 or spaces is stored as 10 digits). */
  private async contact(
    body: unknown,
  ): Promise<{ channel: Channel; value: string }> {
    const raw = (body ?? {}) as Record<string, unknown>;
    const input = {
      email:
        typeof raw.email === 'string' && raw.email.trim()
          ? raw.email.trim()
          : null,
      phone:
        typeof raw.phone === 'string' && raw.phone.trim()
          ? normalizePhone(raw.phone)
          : null,
    };
    const data = await laravelValidate(this.db, input, {
      ...CONTACT_RULES,
      ...(input.phone && { phone: [...CONTACT_RULES.phone, PHONE_FORMAT] }),
    });
    return data.email
      ? { channel: 'email', value: (data.email as string).toLowerCase() }
      : { channel: 'phone', value: data.phone as string };
  }

  private byContact(channel: Channel, value: string) {
    return this.db.query.users.findFirst({
      where: eq(usersTable[channel], value),
      orderBy: [asc(usersTable.id)],
    });
  }

  private async find(id: bigint) {
    return (await this.db.query.users.findFirst({
      where: eq(usersTable.id, id),
      with: { schools: true },
    }))!;
  }

  private current(user: users): SignupStep | null {
    return (SIGNUP_STEPS as readonly string[]).includes(user.signup_step ?? '')
      ? (user.signup_step as SignupStep)
      : null;
  }

  private at(user: users, step: SignupStep) {
    if (user.signup_step !== step) throw wrongStep(this.current(user));
  }

  /** Moves `from` to the next step, only if the user is still on it. */
  private async advance(user: users, from: SignupStep) {
    const to = nextStep(from);
    await this.db
      .update(usersTable)
      .set({ signup_step: to, updated_at: new Date() })
      .where(and(eq(usersTable.id, user.id), eq(usersTable.signup_step, from)));
    return { user: userResource(await this.find(user.id)), step: to };
  }
}

const wrongStep = (step: SignupStep | null) =>
  new ApiException(
    step
      ? 'Finish the current sign-up step first.'
      : 'Your sign-up is already complete.',
    409,
    'signup_step',
    { step: [step ?? 'done'] },
  );
