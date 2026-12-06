import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import { AuditService } from '../cms/audit.service';
import { CurrentUser, Roles } from '../common/decorators/auth.decorators';
import { Client, type ClientInfo } from '../common/decorators/client.decorator';
import { ValidationFailed } from '../common/http/api.exception';
import { ok } from '../common/http/api-response';
import { Role } from '../common/roles';
import type { users } from '../db/types';
import {
  FIELDS,
  MAX_ROWS,
  StudentImportService,
  type ImportRow,
} from './student-import.service';

/** The request body: `{ rows: [{ name, grade, … }], create_classes?: boolean }`. */
function parse(body: unknown): {
  rows: ImportRow[];
  createClasses: boolean;
  invite: boolean;
} {
  const b = (body ?? {}) as {
    rows?: unknown;
    create_classes?: unknown;
    invite?: unknown;
  };
  if (!Array.isArray(b.rows) || !b.rows.length)
    throw ValidationFailed.field('rows', 'Add at least one student row.');
  if (b.rows.length > MAX_ROWS)
    throw ValidationFailed.field(
      'rows',
      `Import up to ${MAX_ROWS} students at a time.`,
    );
  const rows = b.rows.map((r) => {
    const o = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>;
    // Only known columns, as text (numbers from spreadsheets become strings).
    const text = (v: unknown) =>
      typeof v === 'string' || typeof v === 'number'
        ? String(v).slice(0, 255)
        : '';
    return Object.fromEntries(FIELDS.map((f) => [f, text(o[f])]));
  });
  return {
    rows,
    createClasses:
      b.create_classes === true ||
      b.create_classes === 'true' ||
      b.create_classes === 1,
    // not in legacy (2026-12-05): default true; only an explicit false generates passwords.
    invite: ![false, 'false', 0, '0'].includes(b.invite as never),
  };
}

/**
 * not in legacy (2026-11-29): bulk student import for institution admins and branch managers.
 * `check` validates and previews without writing; the import itself writes the valid rows.
 */
@Controller('admin/imports/students')
@Roles(Role.Admin, Role.BranchManager)
export class StudentImportController {
  constructor(
    private readonly imports: StudentImportService,
    private readonly audit: AuditService,
  ) {}

  @Post('check')
  @HttpCode(200)
  async check(@CurrentUser() user: users, @Body() body: unknown) {
    const { rows, createClasses } = parse(body);
    return ok(await this.imports.check(user, rows, { createClasses }));
  }

  @Post()
  @HttpCode(200)
  async run(
    @CurrentUser() user: users,
    @Body() body: unknown,
    @Client() client: ClientInfo,
  ) {
    const { rows, createClasses, invite } = parse(body);
    const out = await this.imports.run(user, rows, { createClasses, invite });
    await this.audit.log(user, client, 'students.imported', null, {
      rows: rows.length,
      imported: out.summary.imported,
      failed: out.summary.failed,
      // not in legacy (2026-12-06): how many invites the import sent.
      invites_sent: out.results.filter((r) => r.student?.invite_url).length,
    });
    return ok(
      out,
      `${out.summary.imported} of ${rows.length} students imported.`,
    );
  }
}
