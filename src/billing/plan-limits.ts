import { asc, eq } from 'drizzle-orm';
import type { Db } from '../db/db';
import { plans } from '../db/schema';

export const PLAN_LIMITS = [
  'max_teachers',
  'max_students',
  'max_branches',
] as const;
export type PlanLimits = Partial<Record<(typeof PLAN_LIMITS)[number], number>>;

/**
 * not in legacy (2026-12-19): how many teachers, students and branches a school plan
 * (`schools.plan`: starter, pro, …) allows, from Plans & pricing. Only the limits that are
 * set; a plan with none (or no row, like Free) leaves the institution's own limits alone.
 */
export async function planLimits(db: Db, plan: string): Promise<PlanLimits> {
  const row = await db.query.plans.findFirst({
    where: eq(plans.key, `school_${plan}`),
    orderBy: [asc(plans.id)],
  });
  return limitsOf(row);
}

export const limitsOf = (
  row?: { [K in (typeof PLAN_LIMITS)[number]]?: number | null } | null,
): PlanLimits =>
  Object.fromEntries(
    PLAN_LIMITS.filter((k) => row?.[k] != null).map((k) => [k, row![k]!]),
  );

/**
 * The limits to write when a school gets `plan`: the plan's own when it moves to another plan.
 * A renewal of the same plan keeps what the school has, so a limit the team raised by hand stays.
 */
export const limitsForChange = async (
  db: Db,
  school: { plan: string },
  plan: string,
): Promise<PlanLimits> =>
  school.plan === plan ? {} : await planLimits(db, plan);
