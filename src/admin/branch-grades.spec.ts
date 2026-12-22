import { branchGrades, gradeOrder } from './branches.service';

describe('branchGrades', () => {
  it('keeps the request out when absent, so an older client keeps the choice', () => {
    expect(branchGrades(undefined)).toBeUndefined();
  });

  it('none chosen means all grades', () => {
    expect(branchGrades([])).toBeNull();
    expect(branchGrades(null)).toBeNull();
    expect(branchGrades(['', '  '])).toBeNull();
  });

  it('trims, removes repeats and sorts 1–10 by number', () => {
    expect(branchGrades(['10', ' 6', '7', '6', '9', 'UKG'])).toEqual([
      '6',
      '7',
      '9',
      '10',
      'UKG',
    ]);
    expect(['LKG', '2', '11', '1'].sort(gradeOrder)).toEqual([
      '1',
      '2',
      '11',
      'LKG',
    ]);
  });
});
