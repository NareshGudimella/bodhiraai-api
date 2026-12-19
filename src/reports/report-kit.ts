import { sql, type SQL } from 'drizzle-orm';
import type { Response } from 'express';
import { sendCsv } from '../cms/csv';
import { ok } from '../common/http/api-response';
import { ApiException, ValidationFailed } from '../common/http/api.exception';
import { pageFrom, pageMeta } from '../common/http/paginate';
import type { Role } from '../common/roles';
import type { Db } from '../db/db';
import type { users } from '../db/types';

/**
 * not in legacy (2026-12-05): the Reports areas (owner items 14 and 15). A report is a
 * definition (filters, columns, one read-only run()); the controllers serve every definition
 * the same way: JSON `{ summary, rows }` + `meta`, and the `.csv` variant of the same rows.
 */
export type Fmt =
  'text' | 'int' | 'pct' | 'paise' | 'date' | 'hours' | 'minutes';
export type Col = { key: string; label: string; fmt?: Fmt };
export type Stat = { label: string; value: number | string | null; fmt?: Fmt };
export type Row = Record<string, string | number | null>;
export type FilterDef = {
  name: string;
  label: string;
  type:
    | 'date'
    | 'select'
    | 'number'
    | 'text'
    | 'institution'
    | 'class'
    | 'branch'
    | 'subject';
  options?: [string, string][];
  min?: number;
  max?: number;
};
export type Result = {
  summary: Stat[];
  columns: Col[];
  rows: Row[];
  chart?: { title: string; x: string; y: string; fmt?: Fmt };
};
export type Ctx = {
  db: Db;
  actor: users;
  /** Validated filters by name (only the ones sent). */
  f: Record<string, string>;
  /** The date window, inclusive Y-m-d (UTC days); the defaults when the report has them. */
  from: string;
  to: string;
};
export type ReportDef = {
  key: string;
  title: string;
  description: string;
  roles: Role[];
  /** Has a date range: `days` is the default length ending today (none: optional), `what` what it filters ("Created"). */
  dates?: { days?: number; what?: string };
  filters: FilterDef[];
  run(ctx: Ctx): Promise<Result>;
};

export const DAY = 86_400_000;
const CSV_MAX = 20_000; // shortcut: rows are built in full and cut at 20,000; stream or page the SQL if exports outgrow it
const dayMs = (d: string) => Date.parse(`${d}T00:00:00Z`);
const isDay = (v: string) =>
  /^\d{4}-\d{2}-\d{2}$/.test(v) &&
  !Number.isNaN(dayMs(v)) &&
  new Date(dayMs(v)).toISOString().slice(0, 10) === v;
/** Reports count India-time (IST) days, like the Payment status page: timestamps are stored in UTC. */
export const IST = sql.raw(`interval '5 hours 30 minutes'`);
/** A UTC timestamp column as its IST wall-clock time, for grouping and display. */
export const ist = (col: string) => sql`(${sql.raw(col)} + ${IST})`;
export const todayUtc = () =>
  new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 10); // today in IST (name kept for callers)

/** Raw SQL for rows: the statement's rows with the pg types the app parses (counts and sums are numbers). */
export async function query<T = Row>(db: Db, s: SQL): Promise<T[]> {
  return (await db.execute(s)).rows as T[];
}

/** `col` inside the window (inclusive IST days) for a UTC timestamp column. */
export const inWindow = (col: string, c: Pick<Ctx, 'from' | 'to'>) =>
  sql`${sql.raw(col)} >= (${c.from}::date - ${IST}) and ${sql.raw(col)} < (${c.to}::date + 1 - ${IST})`;

export const forbidden = () =>
  new ApiException('This action is unauthorized.', 403);

/** Validates `query` against the report's filters: 422 with Laravel-style `errors`, never a silent default for a bad value. */
export function parseFilters(def: ReportDef, q: Record<string, unknown>) {
  const errors: Record<string, string[]> = {};
  const f: Record<string, string> = {};
  const str = (k: string) => {
    const v = q[k];
    return typeof v === 'string' && v !== '' ? v : undefined;
  };
  const bad = (k: string, m: string) => (errors[k] = [m]);
  const dateFilters: FilterDef[] = def.dates
    ? [
        { name: 'from', label: 'From', type: 'date' },
        { name: 'to', label: 'To', type: 'date' },
      ]
    : [];
  for (const d of [...dateFilters, ...def.filters]) {
    const v = str(d.name);
    if (v === undefined) continue;
    if (d.type === 'date') {
      if (!isDay(v))
        bad(d.name, `The ${d.name} field must match the format Y-m-d.`);
    } else if (d.type === 'select') {
      if (!d.options?.some(([o]) => o === v))
        bad(d.name, `The selected ${d.name} is invalid.`);
    } else if (d.type === 'number') {
      if (
        !/^\d{1,6}$/.test(v) ||
        Number(v) < (d.min ?? 0) ||
        Number(v) > (d.max ?? 1_000_000)
      )
        bad(
          d.name,
          `The ${d.name} field must be between ${d.min ?? 0} and ${d.max ?? 1_000_000}.`,
        );
    } else if (d.type === 'text') {
      if (!/^[\w.\- ]{1,40}$/.test(v))
        bad(d.name, `The ${d.name} field is invalid.`);
    } else if (!/^[1-9]\d{0,17}$/.test(v))
      bad(d.name, `The selected ${d.name} is invalid.`);
    if (!errors[d.name]) f[d.name] = v;
  }
  let from = f.from;
  let to = f.to;
  if (def.dates?.days) {
    to ??= todayUtc();
    from ??= new Date(dayMs(to) - (def.dates.days - 1) * DAY)
      .toISOString()
      .slice(0, 10);
  }
  if (from && to && !errors.from && !errors.to) {
    if (from > to)
      bad('to', 'The to field must be a date after or equal to from.');
    else if ((dayMs(to) - dayMs(from)) / DAY + 1 > 366)
      bad('to', 'The range may not be longer than 366 days.');
  }
  const perPage = str('per_page');
  if (perPage && (!/^\d{1,3}$/.test(perPage) || +perPage < 1 || +perPage > 100))
    bad('per_page', 'The per page field must be between 1 and 100.');
  if (Object.keys(errors).length) throw new ValidationFailed(errors);
  // A report with no date default and no dates sent runs over all time.
  return {
    f,
    from: from ?? '1970-01-01',
    to: to ?? todayUtc(),
    perPage: perPage ? Number(perPage) : 25,
    applied: { ...f, ...(def.dates?.days ? { from, to } : {}) },
  };
}

const csvCell = (v: Row[string], fmt?: Fmt) =>
  v !== null && fmt === 'paise' ? (Number(v) / 100).toFixed(2) : v;

/** One report's response: JSON (`{ summary, rows }` + meta, a page of rows) or the CSV of all rows. */
export async function serve(
  def: ReportDef,
  db: Db,
  actor: users,
  q: Record<string, unknown>,
  csv: Response | null,
) {
  if (!def.roles.includes(actor.role as Role)) throw forbidden();
  const p = parseFilters(def, q);
  const r = await def.run({ db, actor, f: p.f, from: p.from, to: p.to });
  if (csv) {
    return sendCsv(
      csv,
      `${def.key}-report.csv`,
      r.columns.map((c) => c.label),
      r.rows
        .slice(0, CSV_MAX)
        .map((row) => r.columns.map((c) => csvCell(row[c.key], c.fmt))),
    );
  }
  const page = pageFrom(q.page);
  return ok(
    {
      summary: r.summary,
      rows: r.rows.slice((page - 1) * p.perPage, page * p.perPage),
    },
    null,
    {
      ...pageMeta(page, p.perPage, r.rows.length),
      report: def.key,
      title: def.title,
      columns: r.columns,
      chart: r.chart ?? null,
      filters: p.applied,
      timezone: 'UTC',
    },
  );
}

/** The catalogue entry for a report (what the page needs to draw its filters). */
export const catalogueEntry = (d: ReportDef) => ({
  key: d.key,
  title: d.title,
  description: d.description,
  dates: d.dates ?? null,
  filters: d.filters,
});

export const pct = (n: number, total: number) =>
  total > 0 ? Math.round((n / total) * 1000) / 10 : 0;
