import { StudentService } from './student.service';

describe('StudentService.gradeOpen', () => {
  it('opens a subject of any grade the student studies (profile or class)', () => {
    // Profile says "A" (a section typed as the grade), the class is 10-A.
    expect(StudentService.gradeOpen(['A', '10'], '10')).toBe(true);
    expect(StudentService.gradeOpen(['A', '10'], '9')).toBe(false);
  });

  it('no grade known, or a subject without a grade: open', () => {
    expect(StudentService.gradeOpen([], '7')).toBe(true);
    expect(StudentService.gradeOpen(['7'], null)).toBe(true);
  });

  it('ignores case', () => {
    expect(StudentService.gradeOpen(['ukg'], 'UKG')).toBe(true);
  });
});
