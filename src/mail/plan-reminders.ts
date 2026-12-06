import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { and, asc, eq, isNotNull, isNull, ne, sql } from 'drizzle-orm';
import { runsCleanup } from '../auth/session-cleanup';
import { USER_MORPH } from '../billing/billing.constants';
import { DB, type Db } from '../db/db';
import {
  email_reminders,
  plans,
  schools,
  subscriptions,
  users,
} from '../db/schema';
import { logSafe } from '../jobs/jobs.service';
import { NoticeMail, webUrl } from './notice-mail.service';

/** The IST calendar date `days` from now, `YYYY-MM-DD`. */
export const istDate = (days: number, now = Date.now()) =>
  new Date(now + 19_800_000 + days * 86_400_000).toISOString().slice(0, 10);

const pretty = (ymd: string) =>
  new Date(`${ymd}T00:00:00Z`).toLocaleDateString('en-IN', {
    timeZone: 'UTC',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });

/**
 * not in legacy (2026-12-06): emails 7 and 1 days before a paid plan ends, and once
 * when it has ended (on its end date, or the first run within 2 days after), to
 * individual students (active subscription) and School Admins (`plan_expires_at`).
 * Each is sent once: `email_reminders` is claimed first (unique kind, subject, end date)
 * and released again if nothing could be sent. Same placement as the session cleanup
 * (the worker, or the API without REDIS_URL); hourly, idempotent.
 */
@Injectable()
export class PlanReminders
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger('PlanReminders');
  private timer: NodeJS.Timeout | null = null;

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly notices: NoticeMail,
  ) {}

  onApplicationBootstrap() {
    if (!runsCleanup(process.env)) return;
    const run = () =>
      this.run().catch((e: unknown) =>
        this.logger.warn(`plan reminders failed: ${logSafe(e)}`),
      );
    setTimeout(() => void run(), 30_000).unref();
    this.timer = setInterval(() => void run(), 3600_000);
    this.timer.unref();
  }

  onApplicationShutdown() {
    if (this.timer) clearInterval(this.timer);
  }

  /** Sends what is due; returns how many reminders went out. */
  async run(now = Date.now()) {
    if (!(await this.notices.enabled('plan_reminders'))) return 0;
    let sent = 0;
    for (const days of [7, 1]) {
      const date = istDate(days, now);
      sent += await this.students(days, date, date);
      sent += await this.schoolAdmins(days, date, date);
    }
    // days 0 = ended: any end date from 2 days ago to today
    const [from, to] = [istDate(-2, now), istDate(0, now)];
    sent += await this.students(0, from, to);
    sent += await this.schoolAdmins(0, from, to);
    return sent;
  }

  /** Claims the reminder; false when it was sent before. */
  private async claim(days: number, type: string, id: bigint, date: string) {
    const [row] = await this.db
      .insert(email_reminders)
      .values({
        kind: days ? `plan_${days}d` : 'plan_ended',
        subject_type: type,
        subject_id: id,
        ref_date: date,
        created_at: new Date(),
      })
      .onConflictDoNothing()
      .returning({ id: email_reminders.id });
    return row?.id ?? null;
  }

  private release(id: bigint) {
    return this.db.delete(email_reminders).where(eq(email_reminders.id, id));
  }

  private lines(
    name: string,
    plan: string,
    days: number,
    date: string,
    link: string,
  ) {
    return [
      `Hi ${name},`,
      '',
      ...(days
        ? [
            `Your ${plan} plan ends on ${pretty(date)} (${days === 1 ? 'tomorrow' : `in ${days} days`}).`,
            'Renew before then to keep your access without a break.',
          ]
        : [
            `Your ${plan} plan ended on ${pretty(date)}.`,
            'You no longer have access to the paid lessons, quizzes and AI tutor until you renew.',
          ]),
      '',
      `Renew: ${link}`,
    ];
  }

  /** not in legacy (2026-12-06): the WhatsApp twin of the reminder, to the same person. */
  private whatsapp(
    days: number,
    to: { name: string; phone: string | null },
    plan: string,
    date: string,
    link: string,
  ) {
    return days
      ? this.notices.whatsapp(
          'plan_reminders',
          'plan_reminder_template',
          to.phone,
          [to.name, plan, pretty(date), link],
        )
      : this.notices.whatsapp(
          'plan_reminders',
          'plan_ended_template',
          to.phone,
          [to.name, plan, link],
        );
  }

  private subject(days: number, date: string) {
    return days
      ? `Your Bodhira.ai plan ends on ${pretty(date)}`
      : 'Your Bodhira.ai plan has ended';
  }

  /** Plans whose end date is from `from` to `to` (YYYY-MM-DD). */
  private async students(days: number, from: string, to: string) {
    const rows = await this.db
      .select({ sub: subscriptions, user: users })
      .from(subscriptions)
      .innerJoin(users, eq(users.id, subscriptions.subscribable_id))
      .where(
        and(
          eq(subscriptions.subscribable_type, USER_MORPH),
          eq(subscriptions.status, 'active'),
          sql`${subscriptions.current_period_end} between ${from}::date and ${to}::date`,
          eq(users.role, 'student'),
          eq(users.status, 'active'),
          isNotNull(users.email),
        ),
      )
      .orderBy(asc(subscriptions.id));
    let sent = 0;
    for (const { sub, user } of rows) {
      const date = (sub.current_period_end as Date).toISOString().slice(0, 10);
      const claim = await this.claim(days, 'subscription', sub.id, date);
      if (!claim) continue;
      const plan = await this.db.query.plans.findFirst({
        where: eq(plans.key, sub.plan),
        orderBy: [asc(plans.id)],
      });
      const planName = plan?.name ?? sub.plan;
      const link = `${webUrl()}/app/plan`;
      const wa = await this.whatsapp(days, user, planName, date, link);
      const ok = await this.notices.notify(
        'plan_reminders',
        user,
        this.subject(days, date),
        this.lines(user.name, planName, days, date, link),
      );
      if (ok || wa) sent++;
      else await this.release(claim);
    }
    return sent;
  }

  private async schoolAdmins(days: number, from: string, to: string) {
    const rows = await this.db
      .select()
      .from(schools)
      .where(
        and(
          sql`${schools.plan_expires_at} between ${from}::date and ${to}::date`,
          ne(schools.plan, 'free'),
          eq(schools.is_direct, false),
          eq(schools.status, 'active'),
          isNull(schools.deleted_at),
        ),
      )
      .orderBy(asc(schools.id));
    let sent = 0;
    for (const school of rows) {
      const date = (school.plan_expires_at as Date).toISOString().slice(0, 10);
      const claim = await this.claim(days, 'school', school.id, date);
      if (!claim) continue;
      const admins = await this.db.query.users.findMany({
        where: and(
          eq(users.school_id, school.id),
          eq(users.role, 'admin'),
          eq(users.status, 'active'),
          isNotNull(users.email),
        ),
        orderBy: [asc(users.id)],
      });
      const plan = await this.db.query.plans.findFirst({
        where: eq(plans.key, `school_${school.plan}`),
        orderBy: [asc(plans.id)],
      });
      let any = false;
      const planName = plan?.name ?? `${school.name} ${school.plan}`;
      const link = `${webUrl()}/app/billing`;
      for (const admin of admins) {
        const wa = await this.whatsapp(days, admin, planName, date, link);
        any =
          (await this.notices.notify(
            'plan_reminders',
            admin,
            this.subject(days, date),
            this.lines(admin.name, planName, days, date, link),
          )) ||
          wa ||
          any;
      }
      if (any) sent++;
      else await this.release(claim);
    }
    return sent;
  }
}
