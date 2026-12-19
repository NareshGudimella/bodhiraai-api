import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, asc, eq } from 'drizzle-orm';
import { schoolBranding } from '../common/branding';
import type { ClientInfo } from '../common/decorators/client.decorator';
import { SettingsService } from '../cms/settings.service';
import { DB, type Db } from '../db/db';
import { CmWhatsappClient } from '../integrations/cm-whatsapp.client';
import type { WhatsappConfig } from '../integrations/integrations';
import {
  templateParams,
  type WhatsappTemplateKey,
} from '../integrations/whatsapp-templates';
import { Role } from '../common/roles';
import { plans, schools, users } from '../db/schema';
import { renderEmail, type EmailDesign } from './email-html';
import { MailService } from './mail.service';

/** The `emails.*` switches in Web Studio (all on until an admin saves the group). */
export type NoticeFlag =
  | 'welcome'
  | 'password_changed'
  | 'account_created'
  | 'lead_notify'
  | 'lead_confirm'
  | 'newsletter_welcome'
  | 'plan_reminders'
  | 'payment_failed'
  | 'plan_activated'
  | 'school_created'
  | 'branch_created';

type Person = {
  email: string | null;
  name?: string | null;
  phone?: string | null;
};
type Recipients = { name: string; emails: string[]; phones?: string[] };
type AccountPerson = Person & {
  school_id: bigint | null;
  username?: string | null;
  role?: string | null;
};

const ROLE_LABEL: Record<string, string> = {
  [Role.Admin]: 'Institution Admin',
  [Role.BranchManager]: 'Branch Manager',
  [Role.Teacher]: 'Teacher',
  [Role.Student]: 'Student',
  [Role.Parent]: 'Parent',
};

export const webUrl = () =>
  (process.env.WEB_URL ?? 'http://localhost:3000').replace(/\/$/, '');

/** The institute's app link (…/get-app/<slug>), else the site's /get-app. */
export const appUrl = (loginUrl: string | null) =>
  loginUrl
    ? loginUrl.replace(/\/login\/([^/]+)$/, '/get-app/$1')
    : `${webUrl()}/get-app`;

/** `12 Dec 2026` (the stored date is UTC midnight). */
const day = (d: Date) =>
  d.toLocaleDateString('en-IN', {
    timeZone: 'UTC',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });

const str = (v: unknown) => (typeof v === 'string' ? v : '');

/** One header line: no line breaks, bounded. */
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, 120);

/** `6 Dec 2026, 10:42 am` (IST; the WhatsApp text has no "IST"). */
const istTime = (d: Date) =>
  d.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    dateStyle: 'medium',
    timeStyle: 'short',
  });

/** `12 Dec 2026, 4:30 pm IST`. */
export const istStamp = (d: Date) =>
  `${d.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' })} IST`;

/** shortcut: a rough user-agent summary, enough for "Chrome on Windows"; swap for a parser if it ever matters. */
export const deviceOf = (ua: string) => {
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /Firefox\//.test(ua)
      ? 'Firefox'
      : /Chrome\//.test(ua)
        ? 'Chrome'
        : /Safari\//.test(ua)
          ? 'Safari'
          : /okhttp|Dart|CFNetwork/i.test(ua)
            ? 'The Bodhira app'
            : null;
  const os = /Android/.test(ua)
    ? 'Android'
    : /iPhone|iPad|iOS/.test(ua)
      ? 'iOS'
      : /Windows/.test(ua)
        ? 'Windows'
        : /Mac OS X|Macintosh/.test(ua)
          ? 'macOS'
          : /Linux/.test(ua)
            ? 'Linux'
            : null;
  return [browser, os].filter(Boolean).join(' on ') || null;
};

/**
 * not in legacy (2026-12-06): the transactional emails legacy never sent (welcome,
 * password changed, account created, lead notices, newsletter welcome, plan
 * reminders). Every send is best effort: a mail failure is logged, never thrown.
 */
@Injectable()
export class NoticeMail {
  private readonly logger = new Logger('NoticeMail');

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly mail: MailService,
    private readonly settings: SettingsService,
    private readonly cm: CmWhatsappClient,
  ) {}

  /**
   * not in legacy (2026-12-06): the WhatsApp twin of an email, to the same person when they
   * have a phone. Needs WhatsApp active, the template set in the panel and the same
   * `emails.*` switch on. Best effort: a failure is logged, never thrown.
   */
  async whatsapp(
    flag: NoticeFlag,
    key: WhatsappTemplateKey & keyof WhatsappConfig,
    phone: string | null | undefined,
    values: string[],
  ) {
    try {
      if (!phone) return false;
      const cfg = await this.cm.active();
      const template = cfg?.[key];
      if (!cfg || typeof template !== 'string' || !template) return false;
      if (!(await this.enabled(flag))) return false;
      await this.cm.sendTemplate(
        cfg,
        phone,
        template,
        templateParams(key, values),
      );
      return true;
    } catch (e) {
      this.logger.error(
        `WhatsApp ${key} failed: ${e instanceof Error ? e.message : String(e)}`,
      );
      return false;
    }
  }

  /** The same message to each of `phones` (an invoice-style recipient list). */
  private async eachPhone(
    flag: NoticeFlag,
    key: WhatsappTemplateKey & keyof WhatsappConfig,
    to: Recipients,
    values: (name: string) => string[],
  ) {
    for (const phone of to.phones ?? [])
      await this.whatsapp(flag, key, phone, values(to.name || 'there'));
  }

  /** Defaults to on; Web Studio → Emails switches each one off. */
  async enabled(flag: NoticeFlag) {
    const v = await this.settings.get(`emails.${flag}`);
    return !(
      v === false ||
      v === 0 ||
      (typeof v === 'string' &&
        ['0', 'false', 'off', 'no'].includes(v.trim().toLowerCase()))
    );
  }

  /** Where lead notices go: `emails.team_address`, else `contact.email`, else nowhere. */
  async teamAddress() {
    for (const k of ['emails.team_address', 'contact.email']) {
      const v = await this.settings.get(k);
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
    return null;
  }

  private async help() {
    const email = await this.settings.get('contact.email');
    const phone = await this.settings.get('contact.phone');
    const how = [email, phone].filter((v) => typeof v === 'string' && v);
    return how.length ? ['', `Need help? Contact us: ${how.join(' · ')}`] : [];
  }

  /** Runs a send that looks things up first; its failure is logged, never thrown (callers do not await). */
  private guard(what: string, f: () => Promise<unknown>) {
    return f().then(
      () => undefined,
      (e: unknown) =>
        this.logger.error(
          `${what} email failed: ${e instanceof Error ? e.message : String(e)}`,
        ),
    );
  }

  /** The body is `lines` + support contact + signature. Resolves true when the mail was handed over. */
  async notify(
    flag: NoticeFlag | null,
    to: Person,
    subject: string,
    lines: string[],
    html?: (help: string[]) => string,
  ) {
    try {
      if (!to.email) return false;
      if (flag && !(await this.enabled(flag))) return false;
      const help = await this.help();
      await this.mail.send({
        to: { address: to.email, name: to.name },
        subject: oneLine(subject),
        text: [...lines, ...help, '', 'Team Bodhira.ai'].join('\n'),
        ...(html && { html: html(help.filter(Boolean)) }),
      });
      return true;
    } catch (e) {
      this.logger.error(
        `Email "${subject.slice(0, 60)}" failed: ${e instanceof Error ? e.message : String(e)}`,
      );
      return false;
    }
  }

  /** `notify` with the designed page; the plain text is made from the same content. */
  private designed(
    flag: NoticeFlag,
    to: Person,
    subject: string,
    d: EmailDesign,
  ) {
    const lines = [
      ...d.paragraphs.flatMap((p) => [p, '']),
      ...(d.box ? d.box.rows.map(([k, v]) => `${k}: ${v}`) : []),
      ...(d.button ? ['', `${d.button.label}: ${d.button.url}`] : []),
      ...(d.note ? ['', d.note] : []),
    ];
    return this.notify(flag, to, subject, lines, (footer) =>
      renderEmail({ ...d, footer }),
    );
  }

  /** The user's institute (name, sign-in page when it turned branding on); Bodhira Direct and no school read as Bodhira.ai. */
  private async institute(schoolId: bigint | null) {
    const school = schoolId
      ? await this.db.query.schools.findFirst({
          where: eq(schools.id, schoolId),
        })
      : null;
    const own = school && !school.is_direct ? school : null;
    const branded = (own && schoolBranding(own)?.login_url) || null;
    return {
      name: own?.name ?? 'Bodhira.ai',
      loginUrl: branded || `${webUrl()}/login`,
      appLink: appUrl(branded),
    };
  }

  /** E1: after a self sign-up (the caller only sends it for an active account). */
  welcome(user: Person & { school_id: bigint | null }) {
    return this.guard('Welcome', () => this.sendWelcome(user));
  }

  private async sendWelcome(user: Person & { school_id: bigint | null }) {
    const first = (user.name ?? '').trim().split(/\s+/)[0] || 'there';
    const { loginUrl, appLink } = await this.institute(user.school_id);
    await this.whatsapp('welcome', 'welcome_template', user.phone, [
      first,
      appLink,
    ]);
    return this.notify('welcome', user, `Welcome to Bodhira.ai, ${first}`, [
      `Hi ${first},`,
      '',
      'Welcome to Bodhira.ai! Your account is ready.',
      '',
      `Sign in: ${loginUrl}`,
      `Get the app: ${webUrl()}/get-app`,
    ]);
  }

  /** E2: never includes the password; says when and from where. */
  async passwordChanged(user: Person, client?: ClientInfo | null) {
    const device = client?.userAgent ? deviceOf(client.userAgent) : null;
    await this.whatsapp(
      'password_changed',
      'password_changed_template',
      user.phone,
      [
        user.name ?? 'there',
        istTime(new Date()),
        `${webUrl()}/forgot-password`,
      ],
    );
    return this.notify(
      'password_changed',
      user,
      'Your Bodhira.ai password was changed',
      [
        `Hi ${user.name ?? 'there'},`,
        '',
        'The password of your Bodhira.ai account was just changed.',
        '',
        `When: ${istStamp(new Date())}`,
        ...(device ? [`Device: ${device}`] : []),
        ...(client?.ip ? [`IP address: ${client.ip}`] : []),
        '',
        `If this wasn't you, reset your password now: ${webUrl()}/forgot-password`,
      ],
    );
  }

  /**
   * E3: someone else made the account. `password` is the temporary one they set: the owner's
   * decision (2026-12-19) is to email it with the sign-in address. Callers must also set
   * `must_change_password`, so it stops working after the first sign-in. Email only: it never
   * goes to WhatsApp or the log.
   */
  accountCreated(user: AccountPerson, password?: string | null) {
    return this.guard('Account created', () =>
      this.sendAccountCreated(user, password || null),
    );
  }

  private async sendAccountCreated(
    user: AccountPerson,
    password: string | null,
  ) {
    const { name, loginUrl } = await this.institute(user.school_id);
    await this.whatsapp(
      'account_created',
      'account_ready_template',
      user.phone,
      [user.name ?? 'there', name, loginUrl],
    );
    if (!user.email) return false;
    const role = ROLE_LABEL[user.role ?? ''];
    const rows: [string, string][] = [
      ...(role ? [['Role', role] as [string, string]] : []),
      ['Email', user.email],
      ...(user.username
        ? [['Username', user.username] as [string, string]]
        : []),
      ...(password
        ? [['Temporary password', password] as [string, string]]
        : []),
    ];
    return this.designed(
      'account_created',
      user,
      'Your Bodhira.ai account is ready',
      {
        preview: `Your sign-in details for ${name}`,
        heading: 'Your account is ready',
        paragraphs: [
          `Hi ${user.name ?? 'there'},`,
          `${name} created a Bodhira.ai account for you.`,
        ],
        box: { title: 'Your sign-in details', rows },
        button: { label: 'Sign in', url: loginUrl },
        note: password
          ? "You'll choose your own password when you first sign in. Don't share or forward this email."
          : "Your administrator will give you a temporary password; you'll set your own when you first sign in.",
      },
    );
  }

  /** E8 (2026-12-19): a new institution, to its own address. Its admins' sign-in details go to each admin (E3). */
  schoolCreated(school: {
    name: string;
    email: string | null;
    code: string | null;
    payment_due?: boolean;
  }) {
    return this.guard('Institution created', () =>
      this.designed(
        'school_created',
        { email: school.email, name: school.name },
        `${school.name} is now on Bodhira.ai`,
        {
          preview: 'Your institution has been set up',
          heading: 'Welcome to Bodhira.ai',
          paragraphs: [
            `${school.name} has been set up on Bodhira.ai.`,
            ...(school.payment_due
              ? [
                  'The plan is not paid yet. Your Institution Admin can sign in and pay it under Billing; everything else opens after the payment.',
                ]
              : []),
            'Each Institution Admin gets a separate email with their own sign-in details. They can then add teachers, students and classes.',
          ],
          box: {
            title: 'Your institution',
            rows: [
              ['Name', school.name],
              ...(school.code
                ? [['Institution code', school.code] as [string, string]]
                : []),
            ],
          },
          button: { label: 'Go to sign in', url: `${webUrl()}/login` },
        },
      ),
    );
  }

  /** E9 (2026-12-19): a new branch, to the institution's address and its active admins (one mail per address). */
  branchCreated(
    school: { id: bigint; name: string; email: string | null },
    branch: {
      name: string;
      code: string | null;
      address: string | null;
      city: string | null;
      state: string | null;
    },
  ) {
    return this.guard('Branch created', async () => {
      const admins = await this.db.query.users.findMany({
        where: and(
          eq(users.school_id, school.id),
          eq(users.role, Role.Admin),
          eq(users.status, 'active'),
        ),
        columns: { name: true, email: true },
      });
      const to = new Map<string, Person>();
      for (const p of [...admins, { name: school.name, email: school.email }])
        if (p.email && !to.has(p.email.toLowerCase()))
          to.set(p.email.toLowerCase(), p);
      const place = [branch.address, branch.city, branch.state]
        .filter(Boolean)
        .join(', ');
      for (const person of to.values())
        await this.designed(
          'branch_created',
          person,
          `New branch added: ${branch.name}`,
          {
            preview: `${branch.name} was added to ${school.name}`,
            heading: 'A new branch was added',
            paragraphs: [
              `Hi ${person.name ?? 'there'},`,
              `${branch.name} is now a branch of ${school.name}. You can add a branch manager, teachers and students to it.`,
            ],
            box: {
              title: 'Branch details',
              rows: [
                ['Branch', branch.name],
                ...(branch.code
                  ? [['Branch code', branch.code] as [string, string]]
                  : []),
                ...(place ? [['Address', place] as [string, string]] : []),
              ],
            },
            button: { label: 'Go to sign in', url: `${webUrl()}/login` },
          },
        );
    });
  }

  /**
   * E4: a public form was saved. The team gets every submitted field and a link to the
   * lead; the visitor gets a thank-you (demo: what happens next). Plain text, so nothing to escape.
   */
  lead(kind: 'contact' | 'enquiry' | 'demo', data: Record<string, unknown>) {
    return this.guard('Lead', () => this.sendLead(kind, data));
  }

  private async sendLead(
    kind: 'contact' | 'enquiry' | 'demo',
    data: Record<string, unknown>,
  ) {
    const L = {
      contact: ['message', 'contact message', '/app/website/contacts'],
      enquiry: ['enquiry', 'enquiry', '/app/enquiries'],
      demo: ['demo request', 'demo request', '/app/website/demos'],
    }[kind];
    const name = str(data.name);
    const fields = Object.entries(data)
      .filter(([, v]) => typeof v === 'string' && v !== '')
      .map(([k, v]) => `${k.replace(/_/g, ' ')}: ${String(v)}`);
    const team = await this.teamAddress();
    if (team)
      await this.notify(
        'lead_notify',
        { email: team },
        `New ${L[1]} from ${name}`,
        [
          `New ${L[1]} from the website:`,
          '',
          ...fields,
          '',
          `Open it: ${webUrl()}${L[2]}`,
        ],
      );
    await this.notify(
      'lead_confirm',
      { email: str(data.email), name },
      `We received your ${L[0]}`,
      [
        `Hi ${name},`,
        '',
        kind === 'demo'
          ? 'Thanks for asking for a demo. Our team will contact you to schedule it.'
          : `Thanks for getting in touch. We have received your ${L[0]} and will get back to you shortly.`,
      ],
    );
  }

  /** E4: a new (or returning) newsletter subscriber. No unsubscribe link exists: they reply to the mail. */
  newsletterWelcome(email: string, name: string | null) {
    return this.notify(
      'newsletter_welcome',
      { email, name },
      "You're subscribed to Bodhira.ai updates",
      [
        `Hi ${name || 'there'},`,
        '',
        "Thanks for subscribing: you'll get Bodhira.ai news and updates at this address.",
        '',
        'To unsubscribe, reply to this email or write to us at any time.',
      ],
    );
  }

  private async planName(key: string) {
    const plan = await this.db.query.plans.findFirst({
      where: eq(plans.key, key),
      orderBy: [asc(plans.id)],
    });
    return plan?.name ?? key;
  }

  /** `₹1,180.00` from paise. */
  private rupees(paise: bigint) {
    return `₹${(Number(paise) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }

  /** Each recipient gets their own mail; true when at least one went out. */
  private async eachOf(
    flag: NoticeFlag,
    to: Recipients,
    subject: string,
    lines: (name: string) => string[],
  ) {
    let any = false;
    for (const address of to.emails)
      any =
        (await this.notify(
          flag,
          { email: address, name: to.name },
          subject,
          lines(to.name || 'there'),
        )) || any;
    return any;
  }

  /** E6: a payment went to `failed` (the caller sends it once, on that transition). Never throws. */
  paymentFailed(
    payment: {
      kind: string;
      plan: string;
      amount_paise: bigint;
      failure_reason: string | null;
    },
    to: Recipients,
  ) {
    return this.guard('Payment failed', async () => {
      const school = payment.kind !== 'individual';
      const plan = await this.planName(
        school ? `school_${payment.plan}` : payment.plan,
      );
      await this.eachOf(
        'payment_failed',
        to,
        "Your Bodhira.ai payment didn't go through",
        (name) => [
          `Hi ${name},`,
          '',
          `Your payment for the ${plan} plan didn't go through.`,
          '',
          `Plan: ${plan}`,
          `Amount: ${this.rupees(payment.amount_paise)}`,
          ...(payment.failure_reason
            ? [`Reason: ${payment.failure_reason}`]
            : []),
          '',
          'No money was taken. If your bank shows a debit, the bank will reverse it in 5–7 working days.',
          '',
          `Try again: ${webUrl()}${school ? '/app/billing' : '/app/plan'}`,
        ],
      );
      await this.eachPhone(
        'payment_failed',
        'payment_failed_template',
        to,
        (name) => [
          name,
          this.rupees(payment.amount_paise),
          plan,
          `${webUrl()}${school ? '/app/billing' : '/app/plan'}`,
        ],
      );
    });
  }

  /** E7: a school plan was switched on with no payment (a manual grant of ₹0). Never throws. */
  planActivated(
    grant: { plan: string; start: Date; end: Date },
    to: Recipients,
  ) {
    return this.guard('Plan activated', async () => {
      const plan = await this.planName(`school_${grant.plan}`);
      await this.eachOf(
        'plan_activated',
        to,
        'Your Bodhira.ai plan is active',
        (name) => [
          `Hi ${name},`,
          '',
          `Your ${plan} plan is now active.`,
          '',
          `Plan: ${plan}`,
          `Period: ${day(grant.start)} – ${day(grant.end)}`,
          'Granted by: Bodhira.ai',
          '',
          `View your plan: ${webUrl()}/app/billing`,
        ],
      );
      await this.eachPhone(
        'plan_activated',
        'plan_activated_template',
        to,
        (name) => [name, plan, day(grant.end), `${webUrl()}/app/billing`],
      );
    });
  }
}
