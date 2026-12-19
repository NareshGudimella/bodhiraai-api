import { writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';

/**
 * not in legacy (2026-12-05): since every checkout and webhook is recorded (payments ledger,
 * payment_events), e2e suites leave rows behind. The run notes the highest ids first and removes
 * newer rows at the end. Local database only: refuses anything but a localhost DATABASE_URL.
 */
type Mark = { p: string; e: string; a: string; l: string };
const MARK = join(__dirname, '.payments-ledger-mark.json');

async function client() {
  const url = process.env.DATABASE_URL ?? '';
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return null;
  }
  // Never touch a remote database from tests.
  if (host !== 'localhost' && host !== '127.0.0.1') return null;
  const c = new Client({ connectionString: url });
  await c.connect();
  return c;
}

export async function setup() {
  const c = await client();
  if (!c) return;
  // audit_logs and login_events too (not in legacy, 2026-12-05): every sign-in and admin action is recorded.
  const r = await c.query<Mark>(
    `select coalesce(max(id),0)::text as p, (select coalesce(max(id),0) from payment_events)::text as e,
       (select coalesce(max(id),0) from audit_logs)::text as a, (select coalesce(max(id),0) from login_events)::text as l
     from payments`,
  );
  writeFileSync(MARK, JSON.stringify(r.rows[0]));
  await c.end();
}

export async function teardown() {
  let mark: Mark;
  try {
    mark = JSON.parse(readFileSync(MARK, 'utf8')) as Mark;
  } catch {
    return;
  }
  const c = await client();
  if (!c) return;
  // not in legacy (2026-12-05): school payments get an invoice (and an in-app notice) too.
  await c.query(
    'delete from invoices where payment_id > $1 and user_id is null',
    [mark.p],
  );
  await c.query(
    `delete from notifications where type like '%PaymentReceived'
       and not exists (select 1 from invoices i where i.id = (data::json->'meta'->>'invoice_id')::bigint)`,
  );
  await c.query('update invoices set payment_id = null where payment_id > $1', [
    mark.p,
  ]);
  await c.query('delete from payments where id > $1', [mark.p]);
  await c.query('delete from payment_events where id > $1', [mark.e]);
  await c.query('delete from audit_logs where id > $1', [mark.a]);
  await c.query('delete from login_events where id > $1', [mark.l]);
  await c.end();
  rmSync(MARK, { force: true });
}

export default setup;
