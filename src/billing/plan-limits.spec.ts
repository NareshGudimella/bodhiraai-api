import type { Db } from '../db/db';
import { limitsForChange, planLimits } from './plan-limits';

const db = (row: object | undefined) =>
  ({
    query: { plans: { findFirst: () => Promise.resolve(row) } },
  }) as unknown as Db;
const row = { max_teachers: 50, max_students: 1000, max_branches: null };

describe('plan limits', () => {
  it('returns only the limits that are set', async () => {
    expect(await planLimits(db(row), 'pro')).toEqual({
      max_teachers: 50,
      max_students: 1000,
    });
    expect(await planLimits(db(undefined), 'free')).toEqual({});
  });

  it('applies on a move to another plan, not on a renewal', async () => {
    expect(await limitsForChange(db(row), { plan: 'free' }, 'pro')).toEqual({
      max_teachers: 50,
      max_students: 1000,
    });
    expect(await limitsForChange(db(row), { plan: 'pro' }, 'pro')).toEqual({});
  });
});
