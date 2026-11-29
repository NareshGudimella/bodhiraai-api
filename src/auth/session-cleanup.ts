import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { logSafe } from '../jobs/jobs.service';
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

  constructor(private readonly tokens: TokenService) {}

  onApplicationBootstrap() {
    if ((process.env.APP_TYPE ?? '').trim().toUpperCase() !== 'WORKER') return;
    const run = () =>
      this.tokens
        .purgeExpired()
        .then((n) => n && this.logger.log(`removed ${n} ended session(s)`))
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
