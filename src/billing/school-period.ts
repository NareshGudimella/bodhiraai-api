import type { schools } from '../db/types';
import { dateString } from '../common/http/laravel';

export type SchoolCycle = 'monthly' | 'yearly';

/**
 * not in legacy (2026-12-19): the dates a school payment covers. Renewing the plan it is on adds
 * the time after the current end date, so paying early loses nothing. Another plan, a lapsed one
 * or a first payment starts today. Monthly is 30 days (as in legacy), yearly one calendar year.
 */
export function schoolPeriod(
  school:
    | Pick<schools, 'plan' | 'plan_expires_at' | 'payment_due'>
    | null
    | undefined,
  plan: string,
  length: SchoolCycle | { days: number },
  now = new Date(),
) {
  const today = new Date(`${dateString(now)}T00:00:00Z`);
  const ends = school?.plan_expires_at;
  const renews =
    !!ends &&
    !school.payment_due &&
    school.plan === plan &&
    ends.getTime() > today.getTime();
  const start = renews ? new Date(ends) : today;
  const end = new Date(start);
  if (length === 'yearly') end.setUTCFullYear(end.getUTCFullYear() + 1);
  else
    end.setUTCDate(
      end.getUTCDate() + (length === 'monthly' ? 30 : length.days),
    );
  return { start, end };
}
