import type { ExecutionContext } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import type { Db } from '../../db/db';
import { SchoolPaymentGuard } from './school-payment.guard';

const setup = (due: boolean) => {
  const findFirst = jest.fn(() => Promise.resolve({ payment_due: due }));
  const guard = new SchoolPaymentGuard(
    { getAllAndOverride: () => false } as unknown as Reflector,
    { query: { schools: { findFirst } } } as unknown as Db,
  );
  const go = (role: string, method: string, path: string, school = 5n) =>
    guard.canActivate({
      getType: () => 'http',
      getHandler: () => undefined,
      getClass: () => undefined,
      switchToHttp: () => ({
        getRequest: () => ({
          method,
          user: { role, school_id: school || null },
          route: { path: `/api/v1${path}` },
        }),
      }),
    } as unknown as ExecutionContext);
  return { go, findFirst };
};

describe('SchoolPaymentGuard', () => {
  it('an unpaid institution: its admin reaches only billing and the account', async () => {
    const { go } = setup(true);
    for (const [m, p] of [
      ['GET', '/admin/billing'],
      ['POST', '/admin/billing/checkout'],
      ['GET', '/auth/me'],
      ['POST', '/auth/logout'],
    ])
      expect(await go('admin', m, p)).toBe(true);
    await expect(go('admin', 'GET', '/admin/users')).rejects.toThrow(
      /not paid yet/,
    );
  });

  it('everyone else in it is blocked, billing included', async () => {
    const { go } = setup(true);
    await expect(go('student', 'GET', '/student/home')).rejects.toThrow();
    await expect(go('teacher', 'GET', '/admin/billing')).rejects.toThrow();
    expect(await go('student', 'GET', '/auth/me')).toBe(true);
  });

  it('a paid institution is looked up once; staff without a school never', async () => {
    const { go, findFirst } = setup(false);
    await go('admin', 'GET', '/admin/users');
    await go('student', 'GET', '/student/home');
    expect(findFirst).toHaveBeenCalledTimes(1);
    await go('super_admin', 'GET', '/super/home', 0n);
    expect(findFirst).toHaveBeenCalledTimes(1);
  });
});
