import { PASSWORD_RE } from '../common/http/rules';
import {
  currentAcademicYear,
  generatePassword,
  parseDate,
} from './student-import.service';

describe('student import helpers', () => {
  it('reads common date formats and rejects impossible dates', () => {
    expect(parseDate('2012-05-31')).toBe('2012-05-31');
    expect(parseDate('31/05/2012')).toBe('2012-05-31');
    expect(parseDate('1-6-2012')).toBe('2012-06-01');
    expect(parseDate('31/02/2012')).toBeNull();
    expect(parseDate('2012/05/31')).toBeNull();
    expect(parseDate('yesterday')).toBeNull();
  });
  it('generates passwords the strength rule accepts', () => {
    for (let i = 0; i < 200; i++)
      expect(PASSWORD_RE.test(generatePassword())).toBe(true);
  });
  it('starts the academic year in April, India time', () => {
    expect(currentAcademicYear(new Date('2026-11-29T10:00:00Z'))).toBe(
      '2026-27',
    );
    expect(currentAcademicYear(new Date('2027-03-31T10:00:00Z'))).toBe(
      '2026-27',
    );
    expect(currentAcademicYear(new Date('2027-03-31T19:00:00Z'))).toBe(
      '2027-28',
    );
  });
});
