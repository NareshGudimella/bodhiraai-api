import { academicYearOf, rng, schoolDays, target } from './seed-sample';

describe('sample data helpers', () => {
  it('builds the same data on every run', () => {
    const a = rng(7);
    const b = rng(7);
    expect([a.next(), a.int(1, 9), a.pick(['x', 'y'])]).toEqual([
      b.next(),
      b.int(1, 9),
      b.pick(['x', 'y']),
    ]);
  });

  it('starts the academic year in April', () => {
    expect(academicYearOf(new Date(Date.UTC(2026, 2, 31)))).toBe('2025-26');
    expect(academicYearOf(new Date(Date.UTC(2026, 3, 1)))).toBe('2026-27');
  });

  it('uses weekdays before today only', () => {
    const today = new Date(Date.UTC(2026, 10, 29, 10)); // a Sunday
    const days = schoolDays(today, 14);
    expect(days).toHaveLength(10);
    expect(days.every((d) => d.getUTCDay() !== 0 && d.getUTCDay() !== 6)).toBe(
      true,
    );
    expect(days[days.length - 1].toISOString().slice(0, 10)).toBe('2026-11-27');
  });

  it('shows the target database without its password', () => {
    const t = target(
      'postgresql://postgres.abc:s3cret@aws-0-ap-south-1.pooler.supabase.com:5432/postgres?sslmode=require',
    );
    expect(t).toBe('aws-0-ap-south-1.pooler.supabase.com:5432/postgres');
    expect(t).not.toContain('s3cret');
  });
});
