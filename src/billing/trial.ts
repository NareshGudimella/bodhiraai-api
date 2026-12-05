import { and, eq } from 'drizzle-orm';
import { phpJsonEncode } from '../common/http/laravel';
import type { Db } from '../db/db';
import { asc } from '../db/helpers';
import { plans, subscriptions } from '../db/schema';
import type { plans as Plan } from '../db/types';

type Writer = Pick<Db, 'insert' | 'query'>;

/** RegisterController::resolvePlan: an active individual plan by key. */
export async function resolveIndividualPlan(
  db: Pick<Db, 'query'>,
  key: unknown,
): Promise<Plan | null> {
  if (typeof key !== 'string' || !key) return null;
  return (
    (await db.query.plans.findFirst({
      where: and(
        eq(plans.key, key),
        eq(plans.audience, 'individual'),
        eq(plans.is_active, true),
      ),
      orderBy: [asc(plans.id)],
    })) ?? null
  );
}

/**
 * The trial subscription of an individual (Bodhira Direct) student: the plan's
 * trial_days, else 7. Shared by self sign-up and by the staff who add students
 * (not in legacy: admin-created Direct students used to get none).
 */
export async function startTrial(
  db: Writer,
  userId: bigint,
  plan: Plan | null,
  cycle: string,
  now = new Date(),
) {
  const trialDays = plan?.trial_days ?? 7;
  const [sub] = await db
    .insert(subscriptions)
    .values({
      subscribable_type: 'App\\Models\\User',
      subscribable_id: userId,
      plan: plan?.key ?? 'trial',
      status: 'trialing',
      trial_ends_at: new Date(now.getTime() + trialDays * 86_400_000),
      meta: phpJsonEncode({ cycle, selected_plan: plan?.key ?? null }),
      created_at: now,
      updated_at: now,
    })
    .returning();
  return { sub, trialDays };
}

/**
 * not in legacy (2026-12-03): sign-up in the PMS's direct-payment mode. No
 * trial: an `incomplete` subscription (no access, like the paywall's choice
 * with live billing) that checkout activates once the payment is verified.
 */
export async function startUnpaid(
  db: Writer,
  userId: bigint,
  plan: Plan | null,
  cycle: string,
  now = new Date(),
) {
  const [sub] = await db
    .insert(subscriptions)
    .values({
      subscribable_type: 'App\\Models\\User',
      subscribable_id: userId,
      plan: plan?.key ?? 'trial',
      status: 'incomplete',
      trial_ends_at: null,
      meta: phpJsonEncode({ cycle, selected_plan: plan?.key ?? null }),
      created_at: now,
      updated_at: now,
    })
    .returning();
  return sub;
}
