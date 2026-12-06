import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, eq, inArray } from 'drizzle-orm';
import { jsonCast } from '../common/http/laravel';
import { DB, type Db } from '../db/db';
import { device_tokens, notifications } from '../db/schema';
import { FcmClient } from '../integrations/fcm.client';
import { JobsService, logSafe } from '../jobs/jobs.service';

const BODY_MAX = 180;

interface PushJob {
  /** Notification row ids (ids only: the text is read when the job runs). */
  ids: string[];
}

type NotificationData = {
  type?: string;
  title?: string;
  body?: string;
  meta?: Record<string, unknown>;
  url?: string;
};

/**
 * not in legacy (2026-12-06): a push (FCM) for every in-app notification, to all of
 * the user's registered devices. There is no separate push preference: push follows
 * the in-app notification. Chat messages create no notifications, so they don't push (not done).
 */
@Injectable()
export class PushService {
  private readonly logger = new Logger('Push');

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly jobs: JobsService,
    private readonly fcm: FcmClient,
  ) {
    jobs.handle('push', (d: PushJob, ctx) => this.deliver(d, ctx.final));
  }

  /** Queues the push for just-written notification rows; never throws. */
  async queue(ids: string[]) {
    if (!ids.length) return;
    try {
      if (!(await this.fcm.active())) return;
      await this.jobs.run('push', { ids } satisfies PushJob, {
        jobId: `push-${ids[0]}`,
        inline: 'background',
      });
    } catch (e) {
      this.logger.warn(`Push not queued: ${logSafe(e)}`);
    }
  }

  private async deliver({ ids }: PushJob, final: boolean) {
    const cfg = await this.fcm.active();
    if (!cfg) return;
    const rows = await this.db.query.notifications.findMany({
      where: inArray(notifications.id, ids),
    });
    const devices = await this.db.query.device_tokens.findMany({
      where: inArray(
        device_tokens.user_id,
        rows.map((r) => r.notifiable_id),
      ),
    });
    for (const n of rows) {
      const d = jsonCast<NotificationData>(n.data) ?? {};
      const data: Record<string, string> = {
        // The ids and url the app routes a tap with (same keys as the inbox's `meta` and `url`).
        ...Object.fromEntries(
          Object.entries(d.meta ?? {})
            .filter(([, v]) =>
              ['string', 'number', 'boolean'].includes(typeof v),
            )
            .map(([k, v]) => [k, String(v)]),
        ),
        ...(d.url && { url: d.url }),
        notification_id: n.id,
        type: d.type ?? '',
      };
      const title = d.title ?? 'Bodhira AI';
      const body = [...(d.body ?? '')].slice(0, BODY_MAX).join('');
      for (const t of devices.filter((x) => x.user_id === n.notifiable_id)) {
        try {
          const res = await this.fcm.send(cfg, t.token, title, body, data);
          if (res === 'invalid')
            await this.db
              .delete(device_tokens)
              .where(and(eq(device_tokens.id, t.id)));
        } catch (e) {
          // Nothing sent yet when the OAuth step fails: let the queue retry; else log and move on.
          this.logger.warn(`Push to device ${t.id} failed: ${logSafe(e)}`);
          if (!final && String((e as Error).message).startsWith('Google OAuth'))
            throw e;
        }
      }
    }
  }
}
