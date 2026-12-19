import { Inject, Injectable } from '@nestjs/common';
import { randomInt } from 'node:crypto';
import { eq, inArray, or, sql } from 'drizzle-orm';
import { ValidationFailed } from '../common/http/api.exception';
import { PASSWORD_RE } from '../common/http/rules';
import { Role } from '../common/roles';
import { DB, type Db } from '../db/db';
import {
  branches as branchesTable,
  classes as classesTable,
  parent_student,
  users as usersTable,
} from '../db/schema';
import type { users } from '../db/types';
import {
  StudentInviteService,
  type InviteOut,
} from '../auth/student-invite.service';
import { AdminService, adminClasses, isBranchManager } from './admin.service';

/** One spreadsheet row, as text (blank cells are empty strings or missing). */
export type ImportRow = Partial<Record<(typeof FIELDS)[number], string>>;
export const FIELDS = [
  'name',
  'email',
  'phone',
  'username',
  'password',
  'gender',
  'dob',
  'grade',
  'section',
  'academic_year',
  'roll_no',
  'branch',
  'parent_name',
  'parent_email',
  'parent_phone',
  'parent_relation',
  'parent_password',
] as const;
export const MAX_ROWS = 500;
const RELATIONS = [
  'mother',
  'father',
  'guardian',
  'grandmother',
  'grandfather',
  'brother',
  'sister',
  'uncle',
  'aunt',
  'other',
];
const GENDERS = ['male', 'female', 'other'];
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE = /^[0-9]{10}$/;
const USERNAME = /^[a-zA-Z0-9._-]+$/;
const YEAR = /^\d{4}-\d{2}$/;

/** "2026-27" for today: a school year starts in April (India time), like the web's year filter. */
export function currentAcademicYear(now = new Date()) {
  const [y, m] = new Intl.DateTimeFormat('en-CA', {
    year: 'numeric',
    month: 'numeric',
    timeZone: 'Asia/Kolkata',
  })
    .format(now)
    .split('-')
    .map(Number);
  const start = m >= 4 ? y : y - 1;
  return `${start}-${String(start + 1).slice(-2)}`;
}

/** A password the strength rule accepts: upper, lower, digit, symbol (10 characters). */
export function generatePassword() {
  const pick = (s: string) => s[randomInt(s.length)];
  const U = 'ABCDEFGHJKLMNPQRSTUVWXYZ',
    L = 'abcdefghijkmnpqrstuvwxyz',
    D = '23456789',
    S = '@#$%&*!?';
  const chars = [
    pick(U),
    pick(U),
    pick(L),
    pick(L),
    pick(L),
    pick(L),
    pick(D),
    pick(D),
    pick(D),
    pick(S),
  ];
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

/** DD/MM/YYYY, DD-MM-YYYY or YYYY-MM-DD → YYYY-MM-DD (null when not a real date). */
export function parseDate(v: string): string | null {
  const m =
    v.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/) ??
    v.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (!m) return null;
  const [y, mo, d] =
    m[1].length === 4 ? [m[1], m[2], m[3]] : [m[3], m[2], m[1]];
  const iso = `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}`;
  const t = new Date(`${iso}T00:00:00Z`);
  return !isNaN(t.getTime()) && t.toISOString().slice(0, 10) === iso
    ? iso
    : null;
}

type Checked = {
  row: number;
  ok: boolean;
  errors: Record<string, string>;
  warnings: string[];
  // What the import would do (filled when ok).
  student?: {
    name: string;
    email: string | null;
    phone: string | null;
    username: string | null;
    password: string | null;
    gender: string | null;
    dob: string | null;
    grade: string;
  };
  branch?: { id: bigint; name: string } | null;
  class?: {
    id: bigint | null;
    label: string;
    grade: string;
    section: string;
    academic_year: string;
    branch_id: bigint | null;
  } | null;
  roll_no?: string | null;
  parent?: {
    existing: { id: bigint; name: string } | null;
    key: string;
    name: string;
    email: string | null;
    phone: string | null;
    password: string | null;
    relation: string | null;
  } | null;
};

/**
 * not in legacy (2026-11-29): students from a spreadsheet, for institution admins and branch
 * managers. `check` validates every row against the file and the database and says what would
 * happen; `run` imports the valid rows with the same create / enrol / link rules as adding one
 * student by hand (AdminService), skips the others, and returns the passwords it generated once.
 */
@Injectable()
export class StudentImportService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly admin: AdminService,
    private readonly invites: StudentInviteService,
  ) {}

  async check(
    actor: users,
    rows: ImportRow[],
    opts: { createClasses: boolean },
  ) {
    const trim = (r: ImportRow) =>
      Object.fromEntries(
        FIELDS.map((f) => [f, (r[f] ?? '').toString().trim()]),
      ) as Record<(typeof FIELDS)[number], string>;
    const data = rows.map(trim);
    const defaultYear = currentAcademicYear();
    const manager = isBranchManager(actor);

    // Everything the rows refer to, in a few queries.
    const lc = (v: string) => v.toLowerCase();
    const emails = [
      ...new Set(
        data
          .flatMap((r) => [r.email, r.parent_email])
          .filter(Boolean)
          .map(lc),
      ),
    ];
    const phones = [
      ...new Set(
        data.flatMap((r) => [r.phone, r.parent_phone]).filter(Boolean),
      ),
    ];
    const usernames = [
      ...new Set(
        data
          .map((r) => r.username)
          .filter(Boolean)
          .map(lc),
      ),
    ];
    const taken =
      emails.length || phones.length || usernames.length
        ? await this.db
            .select({
              id: usersTable.id,
              name: usersTable.name,
              email: usersTable.email,
              phone: usersTable.phone,
              username: usersTable.username,
              role: usersTable.role,
              school_id: usersTable.school_id,
              branch_id: usersTable.branch_id,
            })
            .from(usersTable)
            .where(
              or(
                emails.length
                  ? inArray(sql`lower(${usersTable.email})`, emails)
                  : undefined,
                phones.length ? inArray(usersTable.phone, phones) : undefined,
                usernames.length
                  ? inArray(sql`lower(${usersTable.username})`, usernames)
                  : undefined,
              ),
            )
        : [];
    const byEmail = new Map(
      taken.filter((u) => u.email).map((u) => [lc(u.email!), u]),
    );
    const byPhone = new Map(
      taken.filter((u) => u.phone).map((u) => [u.phone!, u]),
    );
    const byUsername = new Set(
      taken.filter((u) => u.username).map((u) => lc(u.username!)),
    );
    const branchRows = actor.school_id
      ? await this.db
          .select({
            id: branchesTable.id,
            name: branchesTable.name,
            code: branchesTable.code,
          })
          .from(branchesTable)
          .where(eq(branchesTable.school_id, actor.school_id))
      : [];
    const classRows = await this.db
      .select({
        id: classesTable.id,
        grade: classesTable.grade,
        section: classesTable.section,
        academic_year: classesTable.academic_year,
        branch_id: classesTable.branch_id,
      })
      .from(classesTable)
      .where(adminClasses(actor));
    const seats = await this.admin.seatInfo(actor);
    let seatsLeft = seats
      ? Math.max(0, seats.students_max - seats.students_used)
      : Infinity;

    const seen = {
      email: new Map<string, number>(),
      phone: new Map<string, number>(),
      username: new Map<string, number>(),
      roll: new Map<string, number>(),
    };
    const parentsInFile = new Map<string, string>(); // key → parent name, to spot one parent written two ways
    const out: Checked[] = [];

    data.forEach((r, i) => {
      const row = i + 2; // spreadsheet row (row 1 is the header)
      const errors: Record<string, string> = {};
      const warnings: string[] = [];
      const err = (f: string, m: string) => {
        errors[f] ??= m;
      };
      const dup = (
        kind: keyof typeof seen,
        key: string,
        field: string,
        label: string,
      ) => {
        const first = seen[kind].get(key);
        if (first !== undefined) err(field, `Same ${label} as row ${first}.`);
        else seen[kind].set(key, row);
      };

      // Student
      if (!r.name) err('name', 'Name is required.');
      else if (r.name.length > 120)
        err('name', 'Name is longer than 120 characters.');
      if (r.email) {
        if (!EMAIL.test(r.email)) err('email', 'Not a valid email address.');
        else if (byEmail.has(lc(r.email)))
          err('email', 'An account already uses this email.');
        else dup('email', lc(r.email), 'email', 'email');
      }
      if (r.phone) {
        if (!PHONE.test(r.phone)) err('phone', 'Phone must be 10 digits.');
        else if (byPhone.has(r.phone))
          err('phone', 'An account already uses this phone.');
        else dup('phone', r.phone, 'phone', 'phone');
      }
      if (r.username) {
        if (!USERNAME.test(r.username) || r.username.length > 40)
          err('username', 'Letters, digits, . _ and - only (up to 40).');
        else if (byUsername.has(lc(r.username)))
          err('username', 'This username is taken.');
        else dup('username', lc(r.username), 'username', 'username');
      }
      if (
        r.password &&
        (r.password.length < 6 ||
          r.password.length > 128 ||
          !PASSWORD_RE.test(r.password))
      )
        err(
          'password',
          'At least 6 characters with upper and lower case, a digit and a symbol.',
        );
      const gender = r.gender ? lc(r.gender) : null;
      if (gender && !GENDERS.includes(gender))
        err('gender', 'Use male, female or other.');
      let dob: string | null = null;
      if (r.dob) {
        dob = parseDate(r.dob);
        if (!dob) err('dob', 'Use a date like 2012-05-31 or 31/05/2012.');
        else if (
          dob >= new Date().toISOString().slice(0, 10) ||
          dob < '1900-01-01'
        )
          err('dob', 'Date of birth must be in the past.');
      }
      if (!r.grade) err('grade', 'Grade is required.');
      else if (r.grade.length > 10)
        err('grade', 'Grade is longer than 10 characters.');

      // Branch: a branch manager's students are always in its branch.
      let branch: Checked['branch'] = null;
      if (manager) {
        const own = branchRows.find((b) => b.id === actor.branch_id);
        branch = own ? { id: own.id, name: own.name } : null;
        if (
          r.branch &&
          own &&
          ![lc(own.name), lc(own.code ?? '')].includes(lc(r.branch))
        )
          warnings.push(
            `Branch "${r.branch}" ignored: your students join ${own.name}.`,
          );
      } else if (r.branch) {
        const b = branchRows.find(
          (x) =>
            lc(x.name) === lc(r.branch) ||
            (x.code && lc(x.code) === lc(r.branch)),
        );
        if (!b) err('branch', `No branch named "${r.branch}".`);
        else branch = { id: b.id, name: b.name };
      }

      // Class: grade + section + academic year.
      const year = r.academic_year || defaultYear;
      if (r.academic_year && !YEAR.test(r.academic_year))
        err('academic_year', 'Use a year like 2026-27.');
      let cls: Checked['class'] = null;
      if (r.section) {
        if (r.section.length > 10)
          err('section', 'Section is longer than 10 characters.');
        const found = classRows.find(
          (c) =>
            lc(c.grade) === lc(r.grade) &&
            lc(c.section) === lc(r.section) &&
            (c.academic_year ?? '') === year,
        );
        const label = `Grade ${r.grade} - ${r.section.toUpperCase()} (${year})`;
        if (found) {
          cls = {
            id: found.id,
            label,
            grade: found.grade,
            section: found.section,
            academic_year: year,
            branch_id: found.branch_id,
          };
          if (branch && found.branch_id && found.branch_id !== branch.id)
            err('branch', `${label} belongs to another branch.`);
          if (!branch && found.branch_id) {
            const b = branchRows.find((x) => x.id === found.branch_id);
            if (b) branch = { id: b.id, name: b.name };
          }
        } else if (opts.createClasses) {
          cls = {
            id: null,
            label,
            grade: r.grade,
            section: r.section.toUpperCase(),
            academic_year: year,
            branch_id: branch?.id ?? null,
          };
          warnings.push(`${label} will be created.`);
        } else
          err(
            'section',
            `${label} doesn't exist. Create it, or tick "Create missing classes".`,
          );
      } else if (r.roll_no)
        warnings.push('Roll number ignored: no section given.');
      if (r.roll_no && r.roll_no.length > 20)
        err('roll_no', 'Roll number is longer than 20 characters.');
      if (r.roll_no && cls)
        dup(
          'roll',
          `${cls.label}|${lc(r.roll_no)}`,
          'roll_no',
          'roll number in this class',
        );

      // Parent: create, or link the parent account that already has this email / phone.
      let parent: Checked['parent'] = null;
      const anyParent =
        r.parent_name ||
        r.parent_email ||
        r.parent_phone ||
        r.parent_relation ||
        r.parent_password;
      if (anyParent) {
        if (!r.parent_name)
          err('parent_name', 'Parent name is required with parent details.');
        if (!r.parent_email && !r.parent_phone)
          err('parent_phone', 'Give the parent an email or a phone.');
        if (r.parent_email && !EMAIL.test(r.parent_email))
          err('parent_email', 'Not a valid email address.');
        if (r.parent_phone && !PHONE.test(r.parent_phone))
          err('parent_phone', 'Phone must be 10 digits.');
        if (r.parent_email && r.email && lc(r.parent_email) === lc(r.email))
          err('parent_email', "The parent can't use the student's email.");
        if (r.parent_phone && r.phone && r.parent_phone === r.phone)
          err('parent_phone', "The parent can't use the student's phone.");
        const relation = r.parent_relation ? lc(r.parent_relation) : null;
        if (relation && !RELATIONS.includes(relation))
          err('parent_relation', `Use one of: ${RELATIONS.join(', ')}.`);
        if (
          r.parent_password &&
          (r.parent_password.length < 6 || !PASSWORD_RE.test(r.parent_password))
        )
          err(
            'parent_password',
            'At least 6 characters with upper and lower case, a digit and a symbol.',
          );
        const match =
          (r.parent_email && byEmail.get(lc(r.parent_email))) ||
          (r.parent_phone && byPhone.get(r.parent_phone)) ||
          null;
        // not in legacy (2026-11-30): security: a branch manager links parents of its branch only.
        const ownParent =
          !!match &&
          match.role === 'parent' &&
          match.school_id === actor.school_id &&
          (!manager || match.branch_id === actor.branch_id);
        if (match && !ownParent)
          err(
            r.parent_email && byEmail.get(lc(r.parent_email))
              ? 'parent_email'
              : 'parent_phone',
            'This email or phone belongs to another account, not a parent of your institution.',
          );
        const key = r.parent_email
          ? `e:${lc(r.parent_email)}`
          : `p:${r.parent_phone}`;
        const earlier = parentsInFile.get(key);
        if (earlier && r.parent_name && lc(earlier) !== lc(r.parent_name))
          warnings.push(
            `Parent ${r.parent_email || r.parent_phone} is named "${earlier}" in an earlier row; that name is used.`,
          );
        if (!earlier && r.parent_name) parentsInFile.set(key, r.parent_name);
        // A parent's email/phone may repeat across rows (siblings), but not collide with a student's.
        if (r.parent_email && seen.email.has(lc(r.parent_email)))
          err(
            'parent_email',
            `Row ${seen.email.get(lc(r.parent_email))} uses this email for a student.`,
          );
        if (r.parent_phone && seen.phone.has(r.parent_phone))
          err(
            'parent_phone',
            `Row ${seen.phone.get(r.parent_phone)} uses this phone for a student.`,
          );
        if (ownParent)
          warnings.push(`Linked to the existing parent ${match.name}.`);
        parent = {
          existing: ownParent ? { id: match.id, name: match.name } : null,
          key,
          name: earlier ?? r.parent_name,
          email: r.parent_email || null,
          phone: r.parent_phone || null,
          password: r.parent_password || null,
          relation,
        };
      }

      const ok = !Object.keys(errors).length;
      if (ok) {
        if (seatsLeft <= 0) {
          errors.name = `Student limit reached (${seats?.students_max}). Ask the Bodhira team to raise it.`;
        } else seatsLeft--;
      }
      const valid = !Object.keys(errors).length;
      out.push({
        row,
        ok: valid,
        errors,
        warnings,
        ...(valid && {
          student: {
            name: r.name,
            email: r.email || null,
            phone: r.phone || null,
            username: r.username || null,
            password: r.password || null,
            gender,
            dob,
            grade: r.grade,
          },
          branch,
          class: cls,
          roll_no: r.roll_no || null,
          parent,
        }),
      });
    });

    const valid = out.filter((r) => r.ok);
    const parentKeys = new Set(
      valid
        .filter((r) => r.parent && !r.parent.existing)
        .map((r) => r.parent!.key),
    );
    return {
      rows: out,
      summary: {
        total: out.length,
        valid: valid.length,
        invalid: out.length - valid.length,
        new_parents: parentKeys.size,
        linked_parents: new Set(
          valid
            .filter((r) => r.parent?.existing)
            .map((r) => r.parent!.existing!.id),
        ).size,
        new_classes: new Set(
          valid
            .filter((r) => r.class && !r.class.id)
            .map((r) => r.class!.label),
        ).size,
        seats_left: seats
          ? Math.max(0, seats.students_max - seats.students_used)
          : null,
        academic_year: defaultYear,
      },
    };
  }

  /** Imports the rows `check` accepts. Each row on its own: one failure doesn't undo the others. */
  async run(
    actor: users,
    rows: ImportRow[],
    // not in legacy (2026-12-05): `invite` (default true): rows without a password become invited students.
    opts: { createClasses: boolean; invite?: boolean },
  ) {
    const inviteMode = opts.invite !== false;
    const { rows: checked, summary } = await this.check(actor, rows, opts);
    const classIds = new Map<string, bigint>();
    const parents = new Map<
      string,
      {
        id: bigint;
        username: string | null;
        password: string | null;
        created: boolean;
      }
    >();
    const results: {
      row: number;
      ok: boolean;
      error?: string;
      student?: {
        id: bigint;
        public_id: string | null;
        name: string;
        username: string | null;
        password: string | null;
        /** not in legacy (2026-12-05): the invite link, for a row imported as an invited student. */
        invite_url: string | null;
        /** not in legacy (2026-12-05): the institute's own sign-in page (branding on), for the results CSV. */
        login_url: string | null;
        class: string | null;
      };
      parent?: {
        name: string;
        login: string | null;
        password: string | null;
        created: boolean;
      } | null;
    }[] = [];

    for (const c of checked) {
      if (!c.ok) {
        results.push({
          row: c.row,
          ok: false,
          error: Object.values(c.errors)[0],
        });
        continue;
      }
      try {
        const s = c.student!;
        const invited = inviteMode && !s.password;
        const password = s.password ?? (invited ? null : generatePassword());
        const created = await this.admin.createUser(actor, {
          role: Role.Student,
          name: s.name,
          email: s.email,
          phone: s.phone,
          username: s.username,
          password,
          invite: invited,
          gender: s.gender,
          dob: s.dob,
          grade: s.grade,
          branch_id: c.branch?.id ? String(c.branch.id) : null,
        });
        let classLabel: string | null = null;
        if (c.class) {
          const key = c.class.label;
          let id = c.class.id ?? classIds.get(key) ?? null;
          if (!id) {
            const made = await this.admin.createClass(actor, {
              grade: c.class.grade,
              section: c.class.section,
              academic_year: c.class.academic_year,
              branch_id: c.class.branch_id ? String(c.class.branch_id) : null,
            });
            id = made.id;
            classIds.set(key, id);
          }
          const cls = (await this.db.query.classes.findFirst({
            where: eq(classesTable.id, id),
          }))!;
          await this.admin.enrol(actor, cls, created.id, c.roll_no ?? null);
          classLabel = key;
        }
        let parentOut: (typeof results)[number]['parent'] = null;
        if (c.parent) {
          let p = c.parent.existing
            ? {
                id: c.parent.existing.id,
                username: null,
                password: null,
                created: false,
              }
            : parents.get(c.parent.key);
          if (!p) {
            const pw = c.parent.password ?? generatePassword();
            const made = await this.admin.createUser(actor, {
              role: Role.Parent,
              name: c.parent.name,
              email: c.parent.email,
              phone: c.parent.phone,
              password: pw,
              branch_id: c.branch?.id ? String(c.branch.id) : null,
            });
            p = {
              id: made.id,
              username: made.username,
              password: c.parent.password ? null : pw,
              created: true,
            };
            parents.set(c.parent.key, p);
          }
          const now = new Date();
          await this.db
            .insert(parent_student)
            .values({
              parent_id: p.id,
              student_id: created.id,
              relation: c.parent.relation,
              created_at: now,
              updated_at: now,
            })
            .onConflictDoNothing();
          // The generated parent password is shown once, on the first row that created it.
          const first =
            p.created &&
            !results.some(
              (x) => x.parent?.login === (c.parent!.email ?? c.parent!.phone),
            );
          parentOut = {
            name: c.parent.name,
            login: c.parent.email ?? c.parent.phone,
            password: first ? p.password : null,
            created: p.created,
          };
        }
        const invite: InviteOut | null = invited
          ? await this.invites.issue(actor, created)
          : null;
        results.push({
          row: c.row,
          ok: true,
          student: {
            id: created.id,
            public_id: created.public_id,
            name: created.name,
            username: created.username,
            password: s.password ? null : password,
            invite_url: invite?.url ?? null,
            login_url: invite
              ? invite.login_url
              : await this.invites.loginUrl(actor),
            class: classLabel,
          },
          parent: parentOut,
        });
      } catch (e) {
        // A validation error carries the field message; anything else stays generic.
        const fields =
          e instanceof ValidationFailed
            ? (e.getResponse() as { errors?: Record<string, string[]> }).errors
            : undefined;
        const msg = fields
          ? (Object.values(fields)[0]?.[0] ?? 'Invalid row.')
          : 'Could not import this row.';
        results.push({ row: c.row, ok: false, error: msg });
      }
    }
    return {
      results,
      summary: {
        ...summary,
        imported: results.filter((r) => r.ok).length,
        failed: results.filter((r) => !r.ok).length,
      },
    };
  }
}
