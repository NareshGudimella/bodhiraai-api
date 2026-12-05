import { Controller, Get, Inject, Param, Query } from '@nestjs/common';
import { and, desc, eq, gte, inArray, isNotNull, lt, sql } from 'drizzle-orm';
import { Roles } from '../common/decorators/auth.decorators';
import { ok } from '../common/http/api-response';
import { ApiException } from '../common/http/api.exception';
import { iso8601 } from '../common/http/laravel';
import { laravelValidate } from '../common/http/laravel-validator';
import { pageFrom, pageMeta } from '../common/http/paginate';
import { REFERRAL_CODE } from '../common/referral';
import { RoleGroups } from '../common/roles';
import { DB, type Db } from '../db/db';
import { asc } from '../db/helpers';
import { subscriptions, users as usersTable } from '../db/schema';

const USER_TYPE = 'App\\Models\\User';
const DAY = 86_400_000;

/**
 * not in legacy (2026-12-05): who the app/site links (?ref=<code>) brought in. B2C sign-ups
 * land in Bodhira Direct, so the account details are what Sales already sees on
 * /super/direct-students (no masking).
 */
@Controller('super/referrals')
@Roles(...RoleGroups.referrals)
export class ReferralsController {
  constructor(@Inject(DB) private readonly db: Db) {}

  /** `from`/`to` (inclusive days, UTC) → the sign-up window. */
  private async window(query: Record<string, unknown>) {
    const data = await laravelValidate(this.db, query, {
      from: ['nullable', 'date'],
      to: ['nullable', 'date'],
      per_page: ['nullable', 'integer', 'min:1', 'max:100'],
    });
    const day = (v: unknown) => new Date(`${String(v).slice(0, 10)}T00:00:00Z`);
    return {
      perPage: data.per_page ? Number(data.per_page) : 20,
      where: and(
        isNotNull(usersTable.referral_code),
        eq(usersTable.role, 'student'),
        data.from ? gte(usersTable.created_at, day(data.from)) : undefined,
        data.to
          ? lt(usersTable.created_at, new Date(day(data.to).getTime() + DAY))
          : undefined,
      ),
    };
  }

  @Get()
  async list(@Query() query: Record<string, unknown>) {
    const { perPage, where } = await this.window(query);
    const page = pageFrom(query.page);
    const me = sql`${sql.identifier('users')}.${sql.identifier('id')}`;
    const signups = sql<number>`count(*)`.mapWith(Number);
    const [rows, total] = await Promise.all([
      this.db
        .select({
          code: usersTable.referral_code,
          signups,
          // an active subscription: trials are 'trialing'
          paid: sql<number>`count(*) filter (where exists (select 1 from subscriptions as s where s.subscribable_type = ${USER_TYPE} and s.subscribable_id = ${me} and s.status = 'active'))`.mapWith(
            Number,
          ),
          last_signup_at: sql<Date>`max(${usersTable.created_at})`.mapWith(
            (v: string | Date) =>
              v instanceof Date ? v : new Date(`${v.replace(' ', 'T')}Z`),
          ),
        })
        .from(usersTable)
        .where(where)
        .groupBy(usersTable.referral_code)
        .orderBy(desc(signups), asc(usersTable.referral_code))
        .offset((page - 1) * perPage)
        .limit(perPage),
      this.db
        .select({
          n: sql<number>`count(distinct ${usersTable.referral_code})`.mapWith(
            Number,
          ),
        })
        .from(usersTable)
        .where(where),
    ]);
    return ok(
      rows.map((r) => ({
        code: r.code,
        signups: r.signups,
        paid: r.paid,
        last_signup_at: iso8601(r.last_signup_at),
      })),
      null,
      pageMeta(page, perPage, total[0].n),
    );
  }

  @Get(':code')
  async show(
    @Param('code') code: string,
    @Query() query: Record<string, unknown>,
  ) {
    if (!REFERRAL_CODE.test(code)) throw new ApiException('Not found.', 404);
    const { perPage, where } = await this.window(query);
    const page = pageFrom(query.page);
    const mine = and(where, eq(usersTable.referral_code, code.toUpperCase()));
    const [items, total] = await Promise.all([
      this.db.query.users.findMany({
        where: mine,
        orderBy: [desc(usersTable.created_at), asc(usersTable.id)],
        offset: (page - 1) * perPage,
        limit: perPage,
        columns: {
          id: true,
          public_id: true,
          name: true,
          email: true,
          phone: true,
          status: true,
          created_at: true,
        },
      }),
      this.db.$count(usersTable, mine),
    ]);
    const subs = items.length
      ? await this.db
          .select()
          .from(subscriptions)
          .where(
            and(
              eq(subscriptions.subscribable_type, USER_TYPE),
              inArray(
                subscriptions.subscribable_id,
                items.map((u) => u.id),
              ),
            ),
          )
          .orderBy(asc(subscriptions.id))
      : [];
    const latest = new Map(subs.map((s) => [s.subscribable_id, s])); // the newest wins
    return ok(
      items.map((u) => ({
        id: u.id,
        public_id: u.public_id,
        name: u.name,
        email: u.email,
        phone: u.phone,
        status: u.status,
        created_at: iso8601(u.created_at),
        subscription: latest.get(u.id)
          ? {
              plan: latest.get(u.id)!.plan,
              status: latest.get(u.id)!.status,
            }
          : null,
      })),
      null,
      pageMeta(page, perPage, total),
    );
  }
}
