import type { Db } from '../db/db';
import { payments, schools } from '../db/schema';
import { RazorpayGateway } from './gateways';

/** Razorpay sends payment.captured and order.paid for one payment. */
it('a yearly renewal extends from the current end date, once, and opens an unpaid school', async () => {
  const ends = new Date('2099-01-16T00:00:00Z');
  const school: Record<string, unknown> = {
    id: 5n,
    plan: 'pro',
    status: 'active',
    plan_expires_at: ends,
    payment_due: false,
  };
  const payment: Record<string, unknown> = {
    id: 9n,
    school_id: 5n,
    kind: 'school',
    plan: 'pro',
    cycle: 'yearly',
    status: 'pending',
    method: 'upi',
    meta: null,
  };
  let writes = 0;
  const db = {
    query: {
      schools: { findFirst: () => Promise.resolve({ ...school }) },
      payments: { findFirst: () => Promise.resolve({ ...payment }) },
      plans: { findFirst: () => Promise.resolve(undefined) },
    },
    update: (table: unknown) => ({
      set: (v: object) => ({
        where: () => {
          const row = table === schools ? school : payment;
          const open = table !== payments || payment.status !== 'paid';
          if (open) Object.assign(row, v);
          if (open && table === schools) writes++;
          const out = Promise.resolve(open ? [{ id: payment.id }] : []);
          return Object.assign(out, { returning: () => out });
        },
      }),
    }),
  } as unknown as Db;
  const gw = new RazorpayGateway(db, {} as never) as unknown as {
    markPaid(p: unknown, id: string, e: object): Promise<unknown>;
  };
  await gw.markPaid({ ...payment }, 'pay_1', {});
  const want = new Date('2100-01-16T00:00:00Z');
  expect(school.plan_expires_at).toEqual(want);
  // The second event, both after the first and racing it with a stale row.
  await gw.markPaid({ ...payment }, 'pay_1', {});
  await gw.markPaid({ ...payment, status: 'pending' }, 'pay_1', {});
  expect(school.plan_expires_at).toEqual(want);
  expect(writes).toBe(1);

  Object.assign(school, { payment_due: true, plan_expires_at: null });
  Object.assign(payment, { status: 'pending', cycle: 'monthly' });
  await gw.markPaid({ ...payment }, 'pay_2', {});
  expect(school.payment_due).toBe(false);
});
