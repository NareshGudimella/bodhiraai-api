import { Controller, Get, Inject, Param, Query, Res } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { Response } from 'express';
import { CurrentUser, Roles } from '../common/decorators/auth.decorators';
import { ok } from '../common/http/api-response';
import { ApiException } from '../common/http/api.exception';
import { Role, RoleGroups } from '../common/roles';
import { adminClasses, isBranchManager } from '../admin/admin.service';
import { DB, type Db } from '../db/db';
import type { users } from '../db/types';
import { ADMIN_REPORTS } from './admin-reports';
import {
  catalogueEntry,
  forbidden,
  query,
  serve,
  type ReportDef,
} from './report-kit';
import { SUPER_REPORTS } from './super-reports';

/** One report by key (`name` or `name.csv`) as the actor: 404 for an unknown key, 403 for another role's report. */
async function one(
  defs: ReportDef[],
  db: Db,
  actor: users,
  raw: string,
  q: Record<string, unknown>,
  res: Response,
) {
  const csv = raw.endsWith('.csv');
  const def = defs.find((d) => d.key === (csv ? raw.slice(0, -4) : raw));
  if (!def) throw new ApiException('Not found.', 404);
  if (!def.roles.includes(actor.role as Role)) throw forbidden();
  const out = await serve(def, db, actor, q, csv ? res : null);
  if (!csv) res.json(out);
}

const mine = (defs: ReportDef[], u: users) =>
  defs.filter((d) => d.roles.includes(u.role as Role));

/**
 * not in legacy (2026-12-05): the Super Admin's reports (owner item 14). Super admin: all; accounts: the
 * money reports; sales: the institutions and growth reports of the institutions it created.
 */
@Controller('super/reports')
@Roles(...RoleGroups.institutions)
export class SuperReportsController {
  constructor(@Inject(DB) private readonly db: Db) {}

  @Get()
  async catalogue(@CurrentUser() user: users) {
    const sales = user.role === (Role.Sales as string);
    const institutions = await query(
      this.db,
      sql`select id, name from schools where deleted_at is null ${sales ? sql`and created_by = ${user.id}` : sql``} order by name, id`,
    );
    const plans = await query<{ plan: string }>(
      this.db,
      sql`select plan from (select plan from schools union select plan from payments union select plan from subscriptions) x order by plan`,
    );
    return ok(
      [
        ...mine(SUPER_REPORTS, user).map(catalogueEntry),
        // the existing page already is the referral report
        ...(([Role.SuperAdmin, Role.Sales] as string[]).includes(user.role)
          ? [
              {
                key: 'referrals',
                title: 'Referrals',
                description: 'Sign-ups and paid accounts per referral code.',
                href: '/app/referrals',
                dates: null,
                filters: [],
              },
            ]
          : []),
      ],
      null,
      { lookups: { institutions, plans: plans.map((p) => p.plan) } },
    );
  }

  @Get(':report')
  async show(
    @CurrentUser() user: users,
    @Param('report') report: string,
    @Query() q: Record<string, unknown>,
    @Res() res: Response,
  ) {
    return one(SUPER_REPORTS, this.db, user, report, q, res);
  }
}

/**
 * not in legacy (2026-12-05): the institution admin's reports (owner item 15), scoped like /admin/*: the
 * school, and for a branch manager its branch. Fees are for the admin only.
 */
@Controller('admin/reports')
@Roles(...RoleGroups.institutionStaff)
export class AdminReportsController {
  constructor(@Inject(DB) private readonly db: Db) {}

  @Get()
  async catalogue(@CurrentUser() user: users) {
    if (user.school_id === null) throw forbidden();
    const bm = isBranchManager(user);
    const [classes, branches, subjects] = await Promise.all([
      query(
        this.db,
        sql`select id, 'Grade ' || grade || ' - ' || section as name from classes where ${adminClasses(user)} order by grade, section, id`,
      ),
      bm
        ? []
        : query(
            this.db,
            sql`select id, name from branches where school_id = ${user.school_id} order by name, id`,
          ),
      query(
        this.db,
        sql`select id, name from subjects where school_id = ${user.school_id} order by name, id limit 300`,
      ),
    ]);
    return ok(mine(ADMIN_REPORTS, user).map(catalogueEntry), null, {
      lookups: { classes, branches, subjects },
    });
  }

  @Get(':report')
  async show(
    @CurrentUser() user: users,
    @Param('report') report: string,
    @Query() q: Record<string, unknown>,
    @Res() res: Response,
  ) {
    return one(ADMIN_REPORTS, this.db, user, report, q, res);
  }
}
