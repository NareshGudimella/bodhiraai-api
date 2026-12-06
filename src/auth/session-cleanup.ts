import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { and, isNull, lt, or, sql } from 'drizzle-orm';
import { DB, type Db } from '../db/db';
import {
  payment_events,
  student_invites,
  verification_codes,
} from '../db/schema';
import { logSafe } from '../jobs/jobs.service';
import { LoginAudit } from './login-audit.service';
import { TokenService } from './token.service';

/**
 * Where the cleanup runs: on the worker; not in legacy (2026-12-06): also on the
 * API process when no worker can exist (no REDIS_URL, a single-box deploy).
 * Never under Jest, whose suites set up expired rows of their own.
 */
export const runsCleanup = (env: NodeJS.ProcessEnv) =>
  env.JEST_WORKER_ID === undefined &&
  ((env.APP_TYPE ?? '').trim().toUpperCase() === 'WORKER' || !env.REDIS_URL);

/**
 * not in legacy (2026-11-29): deletes sign-in sessions that can no longer
 * be used (and the old long-lived tokens) at start and every hour. Idempotent, so
 * several workers may run it.
 */
@Injectable()
export class SessionCleanup
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger('Sessions');
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly tokens: TokenService,
    private readonly audit: LoginAudit,
    @Inject(DB) private readonly db: Db,
  ) {}

  /** not in legacy (2026-12-06): webhook deliveries are kept 180 days, like login_events. */
  async purgePaymentEvents() {
    const gone = await this.db
      .delete(payment_events)
      .where(lt(payment_events.created_at, sql`now() - interval '180 days'`))
      .returning({ id: payment_events.id });
    return gone.length;
  }

  /** not in legacy (2026-12-06): unused invites revoked or expired more than 90 days ago (never a live one). */
  async purgeInvites() {
    const cutoff = sql`now() - interval '90 days'`;
    const gone = await this.db
      .delete(student_invites)
      .where(
        and(
          isNull(student_invites.used_at),
          or(
            lt(student_invites.revoked_at, cutoff),
            lt(student_invites.expires_at, cutoff),
          ),
        ),
      )
      .returning({ id: student_invites.id });
    return gone.length;
  }

  /** not in legacy (2026-12-06): expired email/phone verification codes. */
  async purgeVerificationCodes() {
    const gone = await this.db
      .delete(verification_codes)
      .where(lt(verification_codes.expires_at, sql`now()`))
      .returning({ id: verification_codes.id });
    return gone.length;
  }

  onApplicationBootstrap() {
    if (!runsCleanup(process.env)) return;
    const run = () =>
      Promise.all([
        this.tokens.purgeExpired(),
        this.audit.purge(),
        this.purgePaymentEvents(),
        this.purgeInvites(),
        this.purgeVerificationCodes(),
      ])
        .then(([n, e, p, i, v]) => {
          if (n) this.logger.log(`removed ${n} ended session(s)`);
          // not in legacy (2026-12-05): login_events are kept 180 days.
          if (e) this.logger.log(`removed ${e} old login event(s)`);
          if (p) this.logger.log(`removed ${p} old payment event(s)`);
          if (i) this.logger.log(`removed ${i} old invite(s)`);
          if (v) this.logger.log(`removed ${v} expired verification code(s)`);
        })
        .catch((e: unknown) =>
          this.logger.warn(`session cleanup failed: ${logSafe(e)}`),
        );
    void run();
    this.timer = setInterval(() => void run(), 3600_000);
    this.timer.unref();
  }

  onApplicationShutdown() {
    if (this.timer) clearInterval(this.timer);
  }
}
