import { Inject, Injectable } from '@nestjs/common';
import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { assertNotDirect } from '../common/direct-school';
import { ValidationFailed } from '../common/http/api.exception';
import { iso8601, modelNotFound, routeId } from '../common/http/laravel';
import { DB, type Db } from '../db/db';
import { asc, countOf } from '../db/helpers';
import {
  branches as branchesTable,
  classes,
  schools as schoolsTable,
  users as usersTable,
} from '../db/schema';
import type { branches, schools } from '../db/types';

/** Rules of a branch (not in legacy, docs/roles-contract.md). */
export const BRANCH_RULES = {
  name: ['required', 'string', 'max:120'],
  code: ['nullable', 'string', 'max:20'],
  address: ['nullable', 'string', 'max:255'],
  city: ['nullable', 'string', 'max:80'],
  state: ['nullable', 'string', 'max:80'],
  // not in legacy (2026-12-22): the grades the branch teaches; empty or absent = all.
  grades: ['nullable', 'array', 'max:20'],
  'grades.*': ['string', 'max:10'],
};

/** The grades as stored: trimmed, unique, in school order; none = NULL (all grades). */
export function branchGrades(v: unknown): string[] | null | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v)) return null;
  const list = [
    ...new Set(
      v
        .filter((g): g is string => typeof g === 'string')
        .map((g) => g.trim())
        .filter(Boolean),
    ),
  ].sort(gradeOrder);
  return list.length ? list : null;
}

/** Grades 1, 2 … 10 by number, then anything else (LKG, UKG) by name. */
export const gradeOrder = (x: string, y: string) =>
  (Number(x) || 99) - (Number(y) || 99) || x.localeCompare(y);

type WithCounts = branches & {
  users_count?: number;
  classes_count?: number;
  students_count?: number;
  teachers_count?: number;
  parents_count?: number;
};

export const branchResource = (b: WithCounts) => ({
  id: b.id,
  public_id: b.public_id,
  school_id: b.school_id,
  name: b.name,
  code: b.code,
  address: b.address,
  city: b.city,
  state: b.state,
  status: b.status,
  grades: b.grades ?? null, // not in legacy (2026-12-22)
  users_count: b.users_count ?? undefined,
  classes_count: b.classes_count ?? undefined,
  // not in legacy (2026-11-29): the branch's people by role (list only).
  students_count: b.students_count ?? undefined,
  teachers_count: b.teachers_count ?? undefined,
  parents_count: b.parents_count ?? undefined,
  created_at: iso8601(b.created_at),
});

/**
 * not in legacy: the branches of an institution, within `schools.max_branches`.
 * Used by the institution admin (/admin/branches) and by the Super Admin, Accounts
 * and Sales (/super/schools/:school/branches). Bodhira Direct has none (422).
 */
@Injectable()
export class BranchesService {
  constructor(@Inject(DB) private readonly db: Db) {}

  list(school: schools) {
    return this.db.query.branches.findMany({
      where: eq(branchesTable.school_id, school.id),
      orderBy: [asc(branchesTable.name), asc(branchesTable.id)],
      extras: (t) => ({
        users_count: countOf(usersTable, 'branch_id', t.id).as('users_count'),
        classes_count: countOf(classes, 'branch_id', t.id).as('classes_count'),
        students_count: countOf(
          usersTable,
          'branch_id',
          t.id,
          (c) => sql`${c('role')} = 'student'`,
        ).as('students_count'),
        teachers_count: countOf(
          usersTable,
          'branch_id',
          t.id,
          (c) => sql`${c('role')} = 'teacher'`,
        ).as('teachers_count'),
        parents_count: countOf(
          usersTable,
          'branch_id',
          t.id,
          (c) => sql`${c('role')} = 'parent'`,
        ).as('parents_count'),
      }),
    });
  }

  /**
   * not in legacy (2026-11-29): each branch's managers, and the school's people and
   * classes not yet in any branch (so the admin can see what still needs placing).
   */
  async overview(school: schools, branchIds: bigint[]) {
    const managers = branchIds.length
      ? await this.db
          .select({
            id: usersTable.id,
            name: usersTable.name,
            email: usersTable.email,
            status: usersTable.status,
            last_login_at: usersTable.last_login_at,
            branch_id: usersTable.branch_id,
          })
          .from(usersTable)
          .where(
            and(
              inArray(usersTable.branch_id, branchIds),
              eq(usersTable.role, 'branch_manager'),
            ),
          )
          .orderBy(asc(usersTable.name))
      : [];
    const [users, classCount] = await Promise.all([
      this.db.$count(
        usersTable,
        and(
          eq(usersTable.school_id, school.id),
          isNull(usersTable.branch_id),
          inArray(usersTable.role, ['student', 'teacher', 'parent']),
        ),
      ),
      this.db.$count(
        classes,
        and(eq(classes.school_id, school.id), isNull(classes.branch_id)),
      ),
    ]);
    const unassigned = { users, classes: classCount };
    return {
      managers: managers.map((m) => ({
        id: m.id,
        name: m.name,
        email: m.email,
        status: m.status,
        last_login_at: iso8601(m.last_login_at),
        branch_id: m.branch_id,
      })),
      unassigned,
    };
  }

  /** A branch of this school; any other branch 404s like a missing one. */
  async find(school: schools, raw: string) {
    const id = routeId(raw, 'Branch');
    const b = await this.db.query.branches.findFirst({
      where: and(
        eq(branchesTable.id, id),
        eq(branchesTable.school_id, school.id),
      ),
    });
    if (!b) throw modelNotFound('Branch', id);
    return b;
  }

  private async assertNameFree(
    schoolId: bigint,
    name: string,
    exceptId?: bigint,
  ) {
    const clash = await this.db.query.branches.findFirst({
      where: and(
        eq(branchesTable.school_id, schoolId),
        eq(branchesTable.name, name),
        exceptId ? ne(branchesTable.id, exceptId) : undefined,
      ),
      columns: { id: true },
    });
    if (clash)
      throw ValidationFailed.field('name', 'The name has already been taken.');
  }

  /** 422 on `name` once the institution has `max_branches` branches. */
  async create(school: schools, data: Record<string, unknown>) {
    assertNotDirect(school, 'have branches');
    const s = (k: string) => (typeof data[k] === 'string' ? data[k] : null);
    await this.assertNameFree(school.id, s('name')!);
    return this.db.transaction(async (tx) => {
      // The school row is locked so two requests can't both take the last branch.
      const [locked] = await tx
        .select({ max: schoolsTable.max_branches })
        .from(schoolsTable)
        .where(eq(schoolsTable.id, school.id))
        .for('update');
      const used = await tx.$count(
        branchesTable,
        eq(branchesTable.school_id, school.id),
      );
      if (used >= locked.max)
        throw ValidationFailed.field(
          'name',
          `Branch limit reached (${locked.max}). Contact the platform admin to raise it.`,
        );
      const now = new Date();
      const [row] = await tx
        .insert(branchesTable)
        .values({
          school_id: school.id,
          name: s('name')!,
          code: s('code'),
          address: s('address'),
          city: s('city'),
          state: s('state'),
          grades: branchGrades(data.grades) ?? null,
          status: 'active',
          created_at: now,
          updated_at: now,
        })
        .returning();
      return row;
    });
  }

  async update(branch: branches, data: Record<string, unknown>) {
    const s = (k: string) => (typeof data[k] === 'string' ? data[k] : null);
    await this.assertNameFree(branch.school_id, s('name')!, branch.id);
    const [row] = await this.db
      .update(branchesTable)
      .set({
        name: s('name')!,
        code: s('code'),
        address: s('address'),
        city: s('city'),
        state: s('state'),
        // Kept when the request leaves it out (an older client).
        ...(data.grades !== undefined && { grades: branchGrades(data.grades) }),
        updated_at: new Date(),
      })
      .where(eq(branchesTable.id, branch.id))
      .returning();
    return row;
  }

  async toggle(branch: branches) {
    const [row] = await this.db
      .update(branchesTable)
      .set({
        status: branch.status === 'active' ? 'inactive' : 'active',
        updated_at: new Date(),
      })
      .where(eq(branchesTable.id, branch.id))
      .returning();
    return row;
  }

  /** Refused while users or classes belong to it (deactivate instead): a branch manager must keep a branch. */
  async remove(branch: branches) {
    const [users, cls] = await Promise.all([
      this.db.$count(usersTable, eq(usersTable.branch_id, branch.id)),
      this.db.$count(classes, eq(classes.branch_id, branch.id)),
    ]);
    if (users || cls)
      throw ValidationFailed.field(
        'branch',
        'This branch still has users or classes. Move them or deactivate the branch instead.',
      );
    await this.db.delete(branchesTable).where(eq(branchesTable.id, branch.id));
  }
}
