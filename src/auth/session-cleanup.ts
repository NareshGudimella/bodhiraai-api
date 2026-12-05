import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { logSafe } from '../jobs/jobs.service';
import { LoginAudit } from './login-audit.service';
import { TokenService } from './token.service';

/**
 * not in legacy (2026-11-29): on the worker, deletes sign-in sessions that can no longer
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
  ) {}

  onApplicationBootstrap() {
    if ((process.env.APP_TYPE ?? '').trim().toUpperCase() !== 'WORKER') return;
    const run = () =>
      Promise.all([this.tokens.purgeExpired(), this.audit.purge()])
        .then(([n, e]) => {
          if (n) this.logger.log(`removed ${n} ended session(s)`);
          // not in legacy (2026-12-05): login_events are kept 180 days.
          if (e) this.logger.log(`removed ${e} old login event(s)`);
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
