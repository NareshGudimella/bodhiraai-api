import { pageFrom } from '../common/http/paginate';
import {
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { and, asc, eq, inArray, isNull, notInArray, sql } from 'drizzle-orm';
import { CurrentUser } from '../common/decorators/auth.decorators';
import { ok } from '../common/http/api-response';
import { iso8601, jsonCast, modelNotFoundClass } from '../common/http/laravel';
import { DB, type Db } from '../db/db';
import { myDesc } from '../db/helpers';
import { notifications } from '../db/schema';
import type { users } from '../db/types';

const USER_MORPH = 'App\\Models\\User';
const PER_PAGE = 25;

type NotificationData = {
  type?: string;
  icon?: string;
  title?: string;
  body?: string;
  meta?: unknown;
  url?: string;
};

/** not in legacy (2026-11-29): notification kinds grouped for the inbox filters. */
export const CATEGORIES: Record<string, string[]> = {
  assignments: ['AssignmentPublished', 'NewSubmission'],
  grades: ['SubmissionGraded'],
  live: ['LiveClassScheduled'],
};
const typesOf = (category: string) =>
  (CATEGORIES[category] ?? []).map((t) => `App\\Notifications\\${t}`);

/** /api/v1/me/notifications — port of Api\V1\Shared\NotificationApiController (any signed-in user). */
@Controller('me/notifications')
export class NotificationController {
  constructor(@Inject(DB) private readonly db: Db) {}

  private mine(user: users) {
    return and(
      eq(notifications.notifiable_type, USER_MORPH),
      eq(notifications.notifiable_id, user.id),
    );
  }

  /** `$user->notifications()->paginate(25)`: newest first, `?page=` like Laravel. */
  @Get()
  async index(
    @CurrentUser() user: users,
    @Query('page') rawPage?: string,
    // not in legacy (2026-11-29): `?filter=unread` and `?category=assignments|grades|live|other`.
    @Query('filter') filter?: string,
    @Query('category') category?: string,
    @Query('with') withExtra?: string,
  ) {
    const page = pageFrom(rawPage);
    const known = Object.values(CATEGORIES)
      .flat()
      .map((t) => `App\\Notifications\\${t}`);
    const where = and(
      this.mine(user),
      filter === 'unread' ? isNull(notifications.read_at) : undefined,
      category === 'other'
        ? notInArray(notifications.type, known)
        : category && CATEGORIES[category]
          ? inArray(notifications.type, typesOf(category))
          : undefined,
    );
    const [rows, total, unread, byType] = await Promise.all([
      this.db.query.notifications.findMany({
        where,
        orderBy: [myDesc(notifications.created_at), asc(notifications.id)],
        offset: (page - 1) * PER_PAGE,
        limit: PER_PAGE,
      }),
      this.db.$count(notifications, where),
      this.db.$count(
        notifications,
        and(this.mine(user), isNull(notifications.read_at)),
      ),
      this.db
        .select({
          type: notifications.type,
          n: sql<number>`count(*)::int`,
          unread: sql<number>`(count(*) filter (where ${notifications.read_at} is null))::int`,
        })
        .from(notifications)
        .where(this.mine(user))
        .groupBy(notifications.type),
    ]);
    const categories = Object.fromEntries(
      [...Object.keys(CATEGORIES), 'other'].map((c) => {
        const rows = byType.filter((r) =>
          c === 'other' ? !known.includes(r.type) : typesOf(c).includes(r.type),
        );
        return [
          c,
          {
            total: rows.reduce((n, r) => n + r.n, 0),
            unread: rows.reduce((n, r) => n + r.unread, 0),
          },
        ];
      }),
    );
    return ok(
      rows.map((n) => {
        const d = jsonCast<NotificationData>(n.data) ?? {};
        return {
          id: n.id,
          type: d.type ?? null,
          icon: d.icon ?? '🔔',
          title: d.title ?? null,
          body: d.body ?? null,
          meta: d.meta ?? [],
          url: d.url ?? null,
          read_at: iso8601(n.read_at),
          created_at: iso8601(n.created_at),
        };
      }),
      null,
      {
        current_page: page,
        per_page: PER_PAGE,
        total,
        last_page: Math.max(1, Math.ceil(total / PER_PAGE)),
        unread_count: unread,
        // not in legacy (2026-11-29): totals per kind for the filter chips, on request only
        // (`?with=categories`), so the legacy meta shape stays as it was.
        ...(withExtra === 'categories' && { categories }),
      },
    );
  }

  @Post('read-all')
  @HttpCode(200)
  async markAllRead(@CurrentUser() user: users) {
    const now = new Date();
    const { rowCount } = await this.db
      .update(notifications)
      .set({ read_at: now, updated_at: now })
      .where(and(this.mine(user), isNull(notifications.read_at)));
    return ok({ marked: rowCount ?? 0 }, 'All read.');
  }

  @Post(':id/read')
  @HttpCode(200)
  async markRead(@CurrentUser() user: users, @Param('id') id: string) {
    const n = await this.db.query.notifications.findFirst({
      where: and(this.mine(user), eq(notifications.id, id)),
    });
    if (!n)
      throw modelNotFoundClass(
        'Illuminate\\Notifications\\DatabaseNotification',
      );
    if (!n.read_at) {
      const now = new Date();
      await this.db
        .update(notifications)
        .set({ read_at: now, updated_at: now })
        .where(eq(notifications.id, id));
    }
    return ok(null, 'Notification marked read.');
  }
}
