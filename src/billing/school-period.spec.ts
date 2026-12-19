import { schoolPeriod } from './school-period';

const d = (s: string) => new Date(`${s}T00:00:00Z`);
const now = new Date('2026-12-19T10:00:00Z');
const school = (over: object = {}) => ({
  plan: 'pro',
  plan_expires_at: d('2027-01-16') as Date | null,
  payment_due: false,
  ...over,
});

describe('schoolPeriod', () => {
  it('a renewal starts at the current end date, so paying early loses nothing', () => {
    expect(schoolPeriod(school(), 'pro', 'monthly', now)).toEqual({
      start: d('2027-01-16'),
      end: d('2027-02-15'),
    });
    expect(schoolPeriod(school(), 'pro', 'yearly', now).end).toEqual(
      d('2028-01-16'),
    );
    expect(schoolPeriod(school(), 'pro', { days: 90 }, now).end).toEqual(
      d('2027-04-16'),
    );
  });

  it.each([
    ['another plan', school(), 'starter'],
    ['a lapsed plan', school({ plan_expires_at: d('2026-12-01') }), 'pro'],
    ['no end date', school({ plan_expires_at: null }), 'pro'],
    ['a first payment', school({ payment_due: true }), 'pro'],
    ['no school', null, 'pro'],
  ])('%s starts today', (_, s, plan) => {
    expect(schoolPeriod(s, plan, 'monthly', now)).toEqual({
      start: d('2026-12-19'),
      end: d('2027-01-18'),
    });
  });
});
