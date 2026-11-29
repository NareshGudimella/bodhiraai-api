import { lastDays, lastMonths, shapeTrends } from './dashboard-insights';

describe('dashboard insights shaping', () => {
  it('lists consecutive days and months ending today', () => {
    expect(lastDays(3, new Date('2026-03-01T00:00:00Z'))).toEqual([
      '2026-02-27',
      '2026-02-28',
      '2026-03-01',
    ]);
    expect(lastMonths(3, new Date('2026-01-15T00:00:00Z'))).toEqual([
      '2025-11',
      '2025-12',
      '2026-01',
    ]);
  });

  it('zero-fills 60 days, keeps the last 30 and totals both halves', () => {
    const days = lastDays(60, new Date('2026-11-28T00:00:00Z'));
    const m = (d: string, n: number) => new Map([[d, n]]);
    const out = shapeTrends(days, {
      users: m(days[59], 4),
      students: m(days[59], 3),
      teachers: m(days[59], 1),
      parents: new Map(),
      attempts: m(days[0], 7),
      lessons: new Map(),
      ai_messages: new Map(),
    });
    expect(out.series_30d).toHaveLength(30);
    expect(out.series_30d[29]).toMatchObject({
      date: '2026-11-28',
      users: 4,
      students: 3,
      parents: 0,
    });
    expect(out.totals.users).toEqual({ current: 4, previous: 0 });
    expect(out.totals.attempts).toEqual({ current: 0, previous: 7 });
  });
});
