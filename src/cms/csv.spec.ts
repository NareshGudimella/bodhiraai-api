import type { Response } from 'express';
import { sendCsv } from './csv';

const csvOf = (rows: (string | number | null)[][]) => {
  let body = '';
  const res = {
    status: () => res,
    type: () => res,
    attachment: () => res,
    send: (b: string) => (body = b),
  };
  sendCsv(res as unknown as Response, 'x.csv', ['a'], rows);
  return body.split('\n').slice(1, -1);
};

describe('sendCsv', () => {
  it('quotes like fputcsv', () => {
    expect(csvOf([['plain'], ['a,b'], ['say "hi"'], [null], [42]])).toEqual([
      'plain',
      '"a,b"',
      '"say ""hi"""',
      '',
      '42',
    ]);
  });

  // security: public form text must not run as a spreadsheet formula.
  it('neutralises formula cells', () => {
    expect(
      csvOf([['=HYPERLINK("http://x")'], ['+1'], ['-2+3'], ['@SUM(A1)'], [-5]]),
    ).toEqual([
      `"'=HYPERLINK(""http://x"")"`,
      "'+1",
      "'-2+3",
      "'@SUM(A1)",
      '-5',
    ]);
  });
});
