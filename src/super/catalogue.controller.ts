import { DESCRIPTION_MAX } from '../common/http/rules';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { insertWithSlug, SLUG_WORD, uniqueViolation } from '../common/slug';
import { and, count, eq, isNull, sql } from 'drizzle-orm';
import { Roles } from '../common/decorators/auth.decorators';
import { ApiException, ValidationFailed } from '../common/http/api.exception';
import { CurrentUser } from '../common/decorators/auth.decorators';
import { Client, type ClientInfo } from '../common/decorators/client.decorator';
import { AuditService } from '../cms/audit.service';
import { ok } from '../common/http/api-response';
import { dirtyFields, phpBool, toModel } from '../common/http/eloquent';
import {
  forbidden,
  iso8601,
  modelNotFound,
  phpJsonEncode,
  routeId,
} from '../common/http/laravel';
import { laravelValidate } from '../common/http/laravel-validator';
import { pageFrom, pageMeta } from '../common/http/paginate';
import { RoleGroups } from '../common/roles';
import { ContentService } from '../content/content.service';
import { DB, type Db } from '../db/db';
import { asc, countOf, myDesc } from '../db/helpers';
import {
  boards as boardsTable,
  chapters,
  plans as plansTable,
  school_syllabus,
  student_enquiries,
  subjects,
  syllabi as syllabiTable,
} from '../db/schema';
import { PLAN_LIMITS } from '../billing/plan-limits';
import type { boards, plans, syllabi, users } from '../db/types';
import { strRandom, strSlug } from '../storage/laravel-str';

type Data = Record<string, unknown>;

// Not in legacy (2026-11-28): boards, classes 1-12, optional academic year and term.
const BOARD_TYPES = ['national', 'state', 'international', 'other'];
const GRADES = Array.from({ length: 12 }, (_, i) => String(i + 1));
const BOARD_MODEL = 'App\\Models\\Board';

export const boardResource = (b: boards) => ({
  id: b.id,
  code: b.code,
  name: b.name,
  type: b.type,
  state: b.state,
  sort_order: b.sort_order,
  is_active: b.is_active,
  created_at: iso8601(b.created_at),
  updated_at: iso8601(b.updated_at),
});

/** "2025-26": the second part is the year after the first. */
const validYear = (y: string) =>
  (Number(y.slice(0, 4)) + 1) % 100 === Number(y.slice(5));

/** Short label of a board in a default syllabus name: its code, or the name of a state or custom board. */
const boardLabel = (b: boards) =>
  b.type === 'state' || b.type === 'other' ? b.name : b.code;

const ENQUIRY_STATUSES = ['new', 'contacted', 'enrolled', 'closed'];
const int = (v: unknown) => Math.trunc(Number(v ?? 0)) || 0;

/**
 * New endpoints for the super admin catalogue, which legacy had only as web
 * routes: platform syllabi (Web\SyllabusController), plans
 * (Web\PlanController) and student enquiries (Web\SuperAdminController).
 */
@Controller('super')
@Roles(...RoleGroups.content)
export class CatalogueController {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly content: ContentService,
    private readonly audit: AuditService,
  ) {}

  private async board(raw: string) {
    const id = routeId(raw, 'Board');
    const b = await this.db.query.boards.findFirst({
      where: eq(boardsTable.id, id),
    });
    if (!b) throw modelNotFound('Board', id);
    return b;
  }

  private boardRules(create: boolean) {
    return {
      ...(create
        ? {
            code: [
              'required',
              'string',
              'max:30',
              'regex:/^[A-Za-z0-9_]+$/',
              'unique:boards,code',
            ],
          }
        : {}),
      // A PATCH may send just the fields it changes (blank = keep).
      name: [create ? 'required' : 'nullable', 'string', 'max:120'],
      type: [create ? 'required' : 'nullable', `in:${BOARD_TYPES.join(',')}`],
      state: ['nullable', 'string', 'max:60'],
      sort_order: ['nullable', 'integer', 'min:0', 'max:9999'],
      is_active: ['nullable', 'boolean'],
    };
  }

  @Get('boards')
  async boards() {
    const rows = await this.db.query.boards.findMany({
      orderBy: [
        asc(boardsTable.sort_order),
        asc(boardsTable.name),
        asc(boardsTable.id),
      ],
    });
    return ok(rows.map(boardResource));
  }

  @Post('boards')
  async boardStore(
    @Body() body: unknown,
    @CurrentUser() actor: users,
    @Client() client: ClientInfo,
  ) {
    const data = await laravelValidate(this.db, body, this.boardRules(true));
    const now = new Date();
    const [b] = await this.db
      .insert(boardsTable)
      .values({
        code: (data.code as string).toUpperCase(),
        name: data.name as string,
        type: data.type as string,
        state: (data.state as string | null) ?? null,
        sort_order: int(data.sort_order),
        is_active:
          data.is_active === null ? true : phpBool(data.is_active ?? true),
        created_at: now,
        updated_at: now,
      })
      .returning();
    await this.audit.log(
      actor,
      client,
      'board.created',
      { type: BOARD_MODEL, id: b.id },
      { code: b.code },
    );
    return ok(boardResource(b), `Board '${b.name}' created.`);
  }

  /** The code is fixed once created (syllabi point at it), so it is not accepted here. */
  @Patch('boards/:board')
  async boardUpdate(
    @Param('board') raw: string,
    @Body() body: unknown,
    @CurrentUser() actor: users,
    @Client() client: ClientInfo,
  ) {
    const b = await this.board(raw);
    const data = await laravelValidate(this.db, body, this.boardRules(false));
    const set: Data = {};
    for (const k of ['name', 'type']) if (data[k] != null) set[k] = data[k];
    if ('state' in data) set.state = data.state;
    if ('sort_order' in data) set.sort_order = int(data.sort_order);
    if ('is_active' in data && data.is_active !== null)
      set.is_active = phpBool(data.is_active);
    const fields = dirtyFields(b, set);
    if (Object.keys(fields).length) {
      await this.db
        .update(boardsTable)
        .set({ ...fields, updated_at: new Date() })
        .where(eq(boardsTable.id, b.id));
      await this.audit.log(
        actor,
        client,
        'board.updated',
        { type: BOARD_MODEL, id: b.id },
        fields,
      );
    }
    const fresh = await this.board(raw);
    return ok(boardResource(fresh), 'Board updated.');
  }

  private async syllabus(raw: string) {
    const id = routeId(raw, 'Syllabus');
    const s = await this.db.query.syllabi.findFirst({
      where: eq(syllabiTable.id, id),
    });
    if (!s) throw modelNotFound('Syllabus', id);
    return s;
  }

  /** Bound Subject that must be a platform subject of the syllabus (else a bare abort). */
  private async syllabusSubject(s: syllabi, raw: string, status: 403 | 404) {
    const id = routeId(raw, 'Subject');
    const subject = await this.db.query.subjects.findFirst({
      where: eq(subjects.id, id),
    });
    if (!subject) throw modelNotFound('Subject', id);
    if (subject.syllabus_id !== s.id || subject.school_id !== null) {
      throw status === 403 ? forbidden() : new ApiException('HTTP error', 404);
    }
    return subject;
  }

  /**
   * SyllabusController::validateSyllabus. Not in legacy: the board must be an active board, grade 1-12,
   * optional academic year and term; the name defaults from them. Uniqueness is the database's
   * (board, grade, year, term) index, see `saveSyllabus`.
   */
  private async validateSyllabus(body: unknown, current?: syllabi) {
    const data = await laravelValidate(this.db, body, {
      board: ['required', 'string', 'max:30', 'exists:boards,code'],
      grade: ['required', `in:${GRADES.join(',')}`],
      academic_year: ['nullable', 'string', 'regex:/^\\d{4}-\\d{2}$/'],
      term: ['nullable', 'string', 'max:40'],
      name: ['nullable', 'string', 'max:120'],
      description: ['nullable', 'string', `max:${DESCRIPTION_MAX}`],
      sort_order: ['nullable', 'integer', 'min:0', 'max:9999'],
      is_active: ['nullable', 'boolean'],
    });
    const year = data.academic_year as string | null | undefined;
    if (year && !validYear(year))
      throw ValidationFailed.field(
        'academic_year',
        'The academic year must be two consecutive years, like 2025-26.',
      );
    const board = await this.db.query.boards.findFirst({
      where: eq(boardsTable.code, data.board as string),
    });
    // A board switched off later does not block editing the syllabi already on it.
    if (!board || (!board.is_active && board.code !== current?.board))
      throw ValidationFailed.field('board', 'The selected board is invalid.');
    return { data, board };
  }

  /** Validated syllabus attributes (present keys only, like fill()). */
  private syllabusFields(data: Data) {
    const out: Data = {};
    for (const k of ['board', 'grade', 'description'])
      if (k in data) out[k] = data[k];
    for (const k of ['academic_year', 'term'])
      if (k in data) out[k] = data[k] ?? null;
    // A blank sort_order or is_active becomes NULL, which the NOT NULL column
    // rejects (a 500 in legacy too).
    if ('sort_order' in data)
      out.sort_order = data.sort_order === null ? null : int(data.sort_order);
    if ('is_active' in data)
      out.is_active = data.is_active === null ? null : phpBool(data.is_active);
    return out;
  }

  @Get('syllabi')
  async syllabi() {
    const rows = await this.db.query.syllabi.findMany({
      orderBy: [
        asc(syllabiTable.sort_order),
        asc(syllabiTable.board),
        asc(syllabiTable.grade),
        asc(syllabiTable.id),
      ],
      extras: (t) => ({
        subjects_count: countOf(subjects, 'syllabus_id', t.id).as(
          'subjects_count',
        ),
        schools_count: countOf(school_syllabus, 'syllabus_id', t.id).as(
          'schools_count',
        ),
        // Not in legacy (2026-11-29): the platform library's own subjects (no school); subjects_count also counts institution copies.
        library_subjects_count: countOf(
          subjects,
          'syllabus_id',
          t.id,
          (c) => sql`${c('school_id')} is null`,
        ).as('library_subjects_count'),
      }),
    });
    return ok(
      rows.map(
        ({ subjects_count, schools_count, library_subjects_count, ...s }) =>
          toModel('syllabi', s, {
            subjects_count,
            schools_count,
            library_subjects_count,
          }),
      ),
    );
  }

  /** "CBSE · Class 10 · 2025-26 · Semester 1" (not in legacy). */
  private defaultName(b: boards, d: Data) {
    return [
      boardLabel(b),
      `Class ${d.grade as string}`,
      d.academic_year,
      d.term,
    ]
      .filter(Boolean)
      .join(' · ')
      .slice(0, 120);
  }

  /** A duplicate (board, class, year, term) is a 422, not a 500. */
  private duplicate(e: unknown): never {
    if (uniqueViolation(e) === 'syllabi_board_grade_year_term_unique')
      throw ValidationFailed.field('grade', 'This syllabus already exists.');
    throw e;
  }

  @Post('syllabi')
  async syllabusStore(@Body() body: unknown) {
    const { data, board } = await this.validateSyllabus(body);
    const fields = this.syllabusFields(data);
    const name = (data.name as string | null) || this.defaultName(board, data);
    const now = new Date();
    const s = await insertWithSlug(
      this.db,
      syllabiTable,
      syllabiTable.slug,
      [data.board, 'grade', data.grade, data.academic_year, data.term]
        .filter(Boolean)
        .join(' '),
      SLUG_WORD.syllabus,
      async (slug) => {
        const [row] = await this.db
          .insert(syllabiTable)
          .values({
            ...(fields as Pick<syllabi, 'board' | 'grade'>),
            name,
            slug,
            created_at: now,
            updated_at: now,
          })
          .returning();
        return row;
      },
    ).catch((e: unknown) => this.duplicate(e));
    return ok({ id: s.id, slug: s.slug }, `Syllabus '${s.name}' created.`);
  }

  @Get('syllabi/:syllabus')
  async syllabusShow(@Param('syllabus') raw: string) {
    const s = await this.syllabus(raw);
    const rows = await this.db.query.subjects.findMany({
      where: and(eq(subjects.syllabus_id, s.id), isNull(subjects.school_id)),
      orderBy: [asc(subjects.sort_order), asc(subjects.name), asc(subjects.id)],
      extras: (t) => ({
        chapters_count: countOf(chapters, 'subject_id', t.id).as(
          'chapters_count',
        ),
      }),
    });
    return ok({
      syllabus: toModel('syllabi', s),
      subjects: rows.map(({ chapters_count, ...x }) =>
        toModel('subjects', x, { chapters_count }),
      ),
    });
  }

  @Patch('syllabi/:syllabus')
  async syllabusUpdate(@Param('syllabus') raw: string, @Body() body: unknown) {
    const s = await this.syllabus(raw);
    const { data } = await this.validateSyllabus(body, s);
    // A blank name keeps the stored one (create fills it in).
    const set = this.syllabusFields(data);
    if (!data.name) delete set.name;
    else set.name = data.name;
    const fields = dirtyFields(s, set);
    if (Object.keys(fields).length) {
      await this.db
        .update(syllabiTable)
        .set({ ...fields, updated_at: new Date() })
        .where(eq(syllabiTable.id, s.id))
        .catch((e: unknown) => this.duplicate(e));
    }
    return ok({ id: s.id, slug: s.slug }, 'Syllabus updated.');
  }

  @Delete('syllabi/:syllabus')
  async syllabusDestroy(@Param('syllabus') raw: string) {
    const s = await this.syllabus(raw);
    await this.db.delete(syllabiTable).where(eq(syllabiTable.id, s.id));
    return ok(null, 'Syllabus deleted.');
  }

  @Post('syllabi/:syllabus/subjects')
  async subjectStore(@Param('syllabus') raw: string, @Body() body: unknown) {
    const s = await this.syllabus(raw);
    const data = await laravelValidate(this.db, body, {
      name: ['required', 'string', 'max:120'],
      icon: ['nullable', 'string', 'max:8'],
      color: ['nullable', 'string', 'max:20'],
      description: ['nullable', 'string', `max:${DESCRIPTION_MAX}`],
    });
    const name = data.name as string;
    const now = new Date();
    // Not in legacy (2026-11-29): "<board> class <grade> <name>", as the 0017 trigger does for other inserts.
    const [subject] = await insertWithSlug(
      this.db,
      subjects,
      subjects.url_slug,
      `${s.board} class ${s.grade} ${name}`,
      SLUG_WORD.subject,
      (url_slug) =>
        this.db
          .insert(subjects)
          .values({
            url_slug,
            syllabus_id: s.id,
            school_id: null,
            name,
            slug: `${strSlug(name)}-${strRandom(4)}`,
            grade: s.grade,
            icon: (data.icon as string | null | undefined) ?? '📘',
            color: (data.color as string | null | undefined) ?? '#C49560',
            description:
              (data.description as string | null | undefined) ?? null,
            is_active: true,
            created_at: now,
            updated_at: now,
          })
          .returning(),
    );
    return ok(
      { id: subject.id, url_slug: subject.url_slug },
      'Subject added to syllabus.',
    );
  }

  @Get('syllabi/:syllabus/subjects/:subject')
  async subjectShow(
    @Param('syllabus') raw: string,
    @Param('subject') subjectRaw: string,
  ) {
    const s = await this.syllabus(raw);
    const subject = await this.syllabusSubject(s, subjectRaw, 404);
    const chapters = await this.content.chaptersFor(subject);
    return ok({
      syllabus: toModel('syllabi', s),
      subject: toModel('subjects', subject),
      chapters: chapters.map(({ lessons_count, ...c }) =>
        toModel('chapters', c, { lessons_count }),
      ),
    });
  }

  @Delete('syllabi/:syllabus/subjects/:subject')
  async subjectDestroy(
    @Param('syllabus') raw: string,
    @Param('subject') subjectRaw: string,
  ) {
    const s = await this.syllabus(raw);
    const subject = await this.syllabusSubject(s, subjectRaw, 403);
    await this.db.delete(subjects).where(eq(subjects.id, subject.id));
    return ok(null, 'Subject removed.');
  }

  @Post('syllabi/:syllabus/subjects/:subject/chapters')
  async chapterStore(
    @Param('syllabus') raw: string,
    @Param('subject') subjectRaw: string,
    @Body() body: unknown,
  ) {
    const s = await this.syllabus(raw);
    const subject = await this.syllabusSubject(s, subjectRaw, 404);
    const data = await laravelValidate(this.db, body, {
      title: ['required', 'string', 'max:160'],
      description: ['nullable', 'string', `max:${DESCRIPTION_MAX}`],
    });
    const c = await this.content.createChapter(subject, data);
    return ok(
      { id: c.id, url_slug: c.url_slug, publish_blocked: c.missing },
      'Chapter added as a draft. It will be published once it has a description and a published lesson.',
    );
  }

  // ── Plans ──

  private async plan(raw: string) {
    const id = routeId(raw, 'Plan');
    const p = await this.db.query.plans.findFirst({
      where: eq(plansTable.id, id),
    });
    if (!p) throw modelNotFound('Plan', id);
    return p;
  }

  private validatePlan(body: unknown, plan?: plans) {
    const limit = plan
      ? ['nullable']
      : ['required_if:audience,school', 'nullable'];
    return laravelValidate(this.db, body, {
      key: [
        'nullable',
        'string',
        'max:50',
        'regex:/^[a-z0-9_]+$/',
        `unique:plans,key${plan ? `,${plan.id}` : ''}`,
      ],
      audience: ['required', 'in:individual,school'],
      name: ['required', 'string', 'max:100'],
      tagline: ['nullable', 'string', 'max:200'],
      description: ['nullable', 'string', `max:${DESCRIPTION_MAX}`],
      features: ['nullable', 'string', 'max:5000'], // newline-separated in the form
      monthly_price: ['required', 'integer', 'min:0', 'max:9999999'],
      yearly_price: ['required', 'integer', 'min:0', 'max:99999999'],
      trial_days: ['nullable', 'integer', 'min:0', 'max:90'],
      is_featured: ['nullable', 'boolean'],
      is_active: ['nullable', 'boolean'],
      sort_order: ['nullable', 'integer', 'min:0', 'max:9999'],
      // not in legacy (2026-12-19): asked for when a school plan is added; the ceilings of the institution form.
      max_teachers: [...limit, 'integer', 'min:1', 'max:100000'],
      max_students: [...limit, 'integer', 'min:1', 'max:1000000'],
      max_branches: [...limit, 'integer', 'min:1', 'max:1000'],
    });
  }

  /** PlanController::payload. */
  private planPayload(data: Data) {
    // Legacy reads $data['key'] directly: a request without the field is a 500.
    if (!('key' in data)) throw new ApiException('Server error', 500);
    const name = data.name as string;
    const features = String((data.features as string | null | undefined) ?? '')
      .split('\n')
      .map((f) => f.trim())
      .filter((f) => f !== '' && f !== '0');
    return {
      key: (data.key as string | null) || strSlug(name, '_'),
      audience: data.audience as string,
      name,
      tagline: (data.tagline as string | null | undefined) ?? null,
      description: (data.description as string | null | undefined) ?? null,
      features: phpJsonEncode(features),
      monthly_price: int(data.monthly_price),
      yearly_price: int(data.yearly_price),
      trial_days: int(data.trial_days ?? 0),
      is_featured: phpBool(data.is_featured ?? false),
      is_active: phpBool(data.is_active ?? true),
      sort_order: int(data.sort_order ?? 0),
      // Not sent: unchanged. Only school plans have limits.
      ...Object.fromEntries(
        PLAN_LIMITS.filter((k) => k in data || data.audience !== 'school').map(
          (k) => [
            k,
            data.audience === 'school' && data[k] != null ? int(data[k]) : null,
          ],
        ),
      ),
    };
  }

  @Roles(...RoleGroups.billing)
  @Get('plans')
  async plans() {
    const rows = await this.db.query.plans.findMany({
      orderBy: [
        asc(plansTable.audience),
        asc(plansTable.sort_order),
        asc(plansTable.name),
        asc(plansTable.id),
      ],
    });
    return ok(rows.map((p) => toModel('plans', p)));
  }

  @Roles(...RoleGroups.billing)
  @Get('plans/:plan')
  async planShow(@Param('plan') raw: string) {
    return ok(toModel('plans', await this.plan(raw)));
  }

  @Roles(...RoleGroups.billing)
  @Post('plans')
  async planStore(@Body() body: unknown) {
    const data = await this.validatePlan(body);
    const now = new Date();
    const payload = this.planPayload(data);
    const [p] = await insertWithSlug(
      this.db,
      plansTable,
      plansTable.slug,
      payload.name,
      SLUG_WORD.plan,
      (slug) =>
        this.db
          .insert(plansTable)
          .values({ ...payload, slug, created_at: now, updated_at: now })
          .returning(),
    );
    return ok({ id: p.id, slug: p.slug }, 'Plan created.');
  }

  @Roles(...RoleGroups.billing)
  @Patch('plans/:plan')
  async planUpdate(@Param('plan') raw: string, @Body() body: unknown) {
    const plan = await this.plan(raw);
    const data = await this.validatePlan(body, plan);
    const fields = dirtyFields(plan, this.planPayload(data));
    if (Object.keys(fields).length) {
      await this.db
        .update(plansTable)
        .set({ ...fields, updated_at: new Date() })
        .where(eq(plansTable.id, plan.id));
    }
    return ok({ id: plan.id, slug: plan.slug }, 'Plan updated.');
  }

  @Roles(...RoleGroups.billing)
  @Delete('plans/:plan')
  async planDestroy(@Param('plan') raw: string) {
    const plan = await this.plan(raw);
    await this.db.delete(plansTable).where(eq(plansTable.id, plan.id));
    return ok(null, 'Plan deleted.');
  }

  @Roles(...RoleGroups.billing)
  @Post('plans/:plan/toggle')
  @HttpCode(200)
  async planToggle(@Param('plan') raw: string) {
    const plan = await this.plan(raw);
    const [p] = await this.db
      .update(plansTable)
      .set({ is_active: !plan.is_active, updated_at: new Date() })
      .where(eq(plansTable.id, plan.id))
      .returning();
    return ok(
      { is_active: p.is_active },
      p.is_active ? `Plan ${p.name} is now active.` : `Plan ${p.name} hidden.`,
    );
  }

  // ── Student enquiries ──

  @Roles(...RoleGroups.leadsRead)
  @Get('enquiries')
  async enquiries(@Query() query: Record<string, unknown>) {
    // `$request->string('status')->toString() ?: null`: no validation.
    const status =
      typeof query.status === 'string' && query.status !== ''
        ? query.status
        : null;
    const where = status ? eq(student_enquiries.status, status) : undefined;
    const page = pageFrom(query.page);
    const [rows, total, groups] = await Promise.all([
      this.db.query.student_enquiries.findMany({
        where,
        orderBy: [
          myDesc(student_enquiries.created_at),
          asc(student_enquiries.id),
        ],
        offset: (page - 1) * 20,
        limit: 20,
      }),
      this.db.$count(student_enquiries, where),
      // Legacy returned the groups in status order.
      this.db
        .select({ status: student_enquiries.status, n: count() })
        .from(student_enquiries)
        .groupBy(student_enquiries.status)
        .orderBy(asc(student_enquiries.status)),
    ]);
    return ok(
      {
        enquiries: rows.map((e) => toModel('student_enquiries', e)),
        counts: Object.fromEntries(groups.map((g) => [g.status, g.n])),
        status,
      },
      null,
      pageMeta(page, 20, total),
    );
  }

  @Roles(...RoleGroups.leadsWrite)
  @Patch('enquiries/:enquiry')
  async enquiryStatus(@Param('enquiry') raw: string, @Body() body: unknown) {
    const id = routeId(raw, 'StudentEnquiry');
    const e = await this.db.query.student_enquiries.findFirst({
      where: eq(student_enquiries.id, id),
    });
    if (!e) throw modelNotFound('StudentEnquiry', id);
    const data = await laravelValidate(this.db, body, {
      status: ['required', `in:${ENQUIRY_STATUSES.join(',')}`],
    });
    const fields = dirtyFields(e, { status: data.status });
    if (Object.keys(fields).length) {
      await this.db
        .update(student_enquiries)
        .set({ ...fields, updated_at: new Date() })
        .where(eq(student_enquiries.id, id));
    }
    return ok({ status: data.status }, 'Enquiry updated.');
  }
}
