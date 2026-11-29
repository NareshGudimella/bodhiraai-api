import { and, desc, eq } from 'drizzle-orm';
import { schoolOf } from '../common/direct-school';
import type { Db } from '../db/db';
import { subscriptions } from '../db/schema';
import type { users } from '../db/types';
import { USER_MORPH } from './billing.constants';

/** What a student's plan unlocks. */
export type PlanFeatures = {
  /** 'school': the school pays; 'individual': the student's own subscription. */
  source: 'school' | 'individual';
  /** The individual plan key (individual_basic, individual_premium, trial), null for school students. */
  plan: string | null;
  ai_tutor: boolean;
  /** No daily AI token cap (the per-minute rate limit still applies). */
  ai_unlimited: boolean;
  /** Downloadable PDFs: the report card and PDF lesson downloads. */
  pdf_downloads: boolean;
};

const ALL = { ai_tutor: true, ai_unlimited: false, pdf_downloads: true };
/** Individual plans as sold (billing.constants / Plans & pricing). Unknown keys get Basic. */
const BY_PLAN: Record<string, Omit<PlanFeatures, 'source' | 'plan'>> = {
  individual_basic: {
    ai_tutor: false,
    ai_unlimited: false,
    pdf_downloads: false,
  },
  individual_premium: {
    ai_tutor: true,
    ai_unlimited: true,
    pdf_downloads: true,
  },
  // The free trial shows everything, with the AI tutor's daily cap.
  trial: ALL,
};

/**
 * not in legacy (2026-11-29): features by plan. School students get everything their school's
 * plan allows (the school's AI cap applies). Individual (Bodhira Direct) students get what their
 * latest subscription's plan includes: Basic has no AI tutor or PDF downloads; Premium adds the
 * AI tutor without a daily cap and PDF downloads. Whether the subscription is current is the
 * paywall's job (SubscriptionAccessService), not this.
 */
export async function planFeatures(db: Db, user: users): Promise<PlanFeatures> {
  if (await schoolOf(db, user)) return { source: 'school', plan: null, ...ALL };
  const sub = await db.query.subscriptions.findFirst({
    where: and(
      eq(subscriptions.subscribable_type, USER_MORPH),
      eq(subscriptions.subscribable_id, user.id),
    ),
    orderBy: [desc(subscriptions.id)],
    columns: { plan: true },
  });
  const plan = sub?.plan ?? null;
  return {
    source: 'individual',
    plan,
    ...(BY_PLAN[plan ?? ''] ?? BY_PLAN.individual_basic),
  };
}
