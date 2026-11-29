import { Inject, Injectable } from '@nestjs/common';
import { insertWithSlug, SLUG_WORD } from '../common/slug';
import { eq, inArray, max } from 'drizzle-orm';
import { dirtyFields, phpBool } from '../common/http/eloquent';
import { forbidden, phpJsonEncode } from '../common/http/laravel';
import { ApiException, ValidationFailed } from '../common/http/api.exception';
import { chapterMissing, lessonMissing, quizMissing } from './readiness';
import { publishChapterIfReady } from './publish';
import { Role } from '../common/roles';
import { DB, type Db } from '../db/db';
import { asc, countOf, mySum } from '../db/helpers';
import {
  chapters as chaptersTable,
  lessons as lessonsTable,
  questions as questionsTable,
  quizzes as quizzesTable,
  subjects as subjectsTable,
} from '../db/schema';
import type {
  chapters,
  lessons,
  questions,
  quizzes,
  subjects,
  users,
} from '../db/types';
import { strRandom, strSlug } from '../storage/laravel-str';

type Data = Record<string, unknown>;

const int = (v: unknown) => Math.trunc(Number(v ?? 0)) || 0;
const id = (v: unknown) =>
  v === null || v === undefined ? null : BigInt(v as string);

/** Port of App\Services\ContentService plus the guards in Web\ContentController. */
@Injectable()
export class ContentService {
  constructor(@Inject(DB) private readonly db: Db) {}

  /** ContentController::guardSubject: another school's subject is 403 (bare abort). */
  guardSubject(user: users, subject: { school_id: bigint | null } | null) {
    if (!subject) throw new ApiException('HTTP error', 404);
    if (
      subject.school_id &&
      user.school_id &&
      subject.school_id !== user.school_id
    ) {
      throw forbidden();
    }
  }

  /** ContentController::guardQuiz: the author, a super admin, or an admin of the quiz's school. */
  guardQuiz(user: users, quiz: quizzes | null) {
    if (!quiz) throw new ApiException('HTTP error', 404);
    if (quiz.created_by !== user.id) {
      const admin = (user.role as Role) === Role.Admin;
      if (
        (user.role as Role) !== Role.SuperAdmin &&
        (user.role as Role) !== Role.ContentManager &&
        (!admin || quiz.school_id !== user.school_id)
      ) {
        throw forbidden();
      }
    }
  }

  /** Subjects visible to the user (all of them for a super admin). */
  private subjectScope(user: users) {
    return user.school_id
      ? eq(subjectsTable.school_id, user.school_id)
      : undefined;
  }

  async library(user: users) {
    const subjects = await this.db.query.subjects.findMany({
      where: this.subjectScope(user),
      orderBy: [asc(subjectsTable.name), asc(subjectsTable.id)],
      extras: (t) => ({
        chapters_count: countOf(chaptersTable, 'subject_id', t.id).as(
          'chapters_count',
        ),
        quizzes_count: countOf(quizzesTable, 'subject_id', t.id).as(
          'quizzes_count',
        ),
      }),
    });
    const ids = subjects.map((s) => s.id);
    return {
      subjects,
      totals: {
        subjects: subjects.length,
        chapters: await this.db.$count(
          chaptersTable,
          inArray(chaptersTable.subject_id, ids),
        ),
        lessons: await this.db.$count(
          lessonsTable,
          inArray(
            lessonsTable.chapter_id,
            this.db
              .select({ id: chaptersTable.id })
              .from(chaptersTable)
              .where(inArray(chaptersTable.subject_id, ids)),
          ),
        ),
        quizzes: await this.db.$count(
          quizzesTable,
          inArray(quizzesTable.subject_id, ids),
        ),
      },
    };
  }

  chaptersFor(subject: { id: bigint }) {
    return this.db.query.chapters.findMany({
      where: eq(chaptersTable.subject_id, subject.id),
      orderBy: [asc(chaptersTable.sort_order), asc(chaptersTable.id)],
      extras: (t) => ({
        lessons_count: countOf(lessonsTable, 'chapter_id', t.id).as(
          'lessons_count',
        ),
      }),
    });
  }

  async createChapter(subject: subjects, data: Data) {
    const [{ top }] = await this.db
      .select({ top: max(chaptersTable.sort_order) })
      .from(chaptersTable)
      .where(eq(chaptersTable.subject_id, subject.id));
    const now = new Date();
    const title = data.title as string;
    const [row] = await insertWithSlug(
      this.db,
      chaptersTable,
      chaptersTable.url_slug,
      title,
      SLUG_WORD.chapter,
      (url_slug) =>
        this.db
          .insert(chaptersTable)
          .values({
            url_slug,
            subject_id: subject.id,
            title,
            slug: `${strSlug(title)}-${strRandom(4)}`,
            description:
              (data.description as string | null | undefined) ?? null,
            sort_order: int(data.sort_order ?? (top ?? 0) + 1),
            // not in legacy (2026-11-29): a new chapter has no lessons, so it starts as a
            // draft and publishes itself once ready (src/content/publish.ts).
            is_published: false,
            publish_when_ready: phpBool(data.is_published ?? true),
            created_at: now,
            updated_at: now,
          })
          .returning(),
    );
    return Object.assign(row, {
      missing: chapterMissing(row, []),
    });
  }

  /**
   * not in legacy (2026-11-29): edit a chapter and publish or unpublish it. Publishing
   * an incomplete chapter is refused with what is missing (422 `is_published`).
   */
  async updateChapter(chapter: chapters, data: Data) {
    const set: Data = {};
    if (typeof data.title === 'string' && data.title.trim())
      set.title = data.title;
    if ('description' in data) set.description = data.description;
    if ('sort_order' in data && data.sort_order !== null)
      set.sort_order = int(data.sort_order);
    if ('is_published' in data) {
      const want = phpBool(data.is_published);
      if (want) {
        const rows = await this.db.query.lessons.findMany({
          where: eq(lessonsTable.chapter_id, chapter.id),
          columns: { is_published: true },
        });
        const missing = chapterMissing(
          { ...chapter, ...(set as Partial<chapters>) },
          rows,
        );
        // Already published with the same gaps (from before these rules): may stay published.
        const before = chapter.is_published
          ? chapterMissing(chapter, rows)
          : null;
        if (
          missing.length &&
          !(before && missing.every((m) => before.includes(m)))
        )
          throw new ValidationFailed({ is_published: missing });
      }
      set.is_published = want;
      set.publish_when_ready = false;
    }
    const fields = dirtyFields(chapter, set);
    if (!Object.keys(fields).length) return chapter;
    const [row] = await this.db
      .update(chaptersTable)
      .set({ ...fields, updated_at: new Date() })
      .where(eq(chaptersTable.id, chapter.id))
      .returning();
    return row;
  }

  /**
   * not in legacy (2026-11-29): a lesson saved as published but not complete is kept as a
   * draft that publishes itself once nothing is missing (e.g. its video has processed).
   */
  private gateLesson<T extends Parameters<typeof lessonMissing>[0]>(
    row: T,
    want: boolean,
    before?: string[],
  ) {
    const missing = lessonMissing(row);
    // Already published with the same gaps (from before these rules): stays published.
    const grandfathered = !!before && missing.every((m) => before.includes(m));
    return want && missing.length && !grandfathered
      ? { is_published: false, publish_when_ready: true, missing }
      : {
          is_published: want,
          publish_when_ready: false,
          missing: want ? [] : missing,
        };
  }

  async deleteChapter(chapter: chapters) {
    await this.db.delete(chaptersTable).where(eq(chaptersTable.id, chapter.id));
  }

  async createLesson(chapter: chapters, data: Data) {
    const draft = {
      type: (data.type as string | undefined) ?? 'video',
      title: data.title as string,
      thumbnail: (data.thumbnail as string | null | undefined) ?? null,
      content_url: (data.content_url as string | null | undefined) ?? null,
      content_body: (data.content_body as string | null | undefined) ?? null,
      duration_sec: int(data.duration_sec),
      video_status: (data.video_status as string | null | undefined) ?? null,
      video_hls_path:
        (data.video_hls_path as string | null | undefined) ?? null,
    };
    const gate = this.gateLesson(draft, phpBool(data.is_published ?? true));
    const [{ top }] = await this.db
      .select({ top: max(lessonsTable.sort_order) })
      .from(lessonsTable)
      .where(eq(lessonsTable.chapter_id, chapter.id));
    const now = new Date();
    const title = data.title as string;
    const str = (k: string) => (data[k] as string | null | undefined) ?? null;
    const [row] = await insertWithSlug(
      this.db,
      lessonsTable,
      lessonsTable.url_slug,
      title,
      SLUG_WORD.lesson,
      (url_slug) =>
        this.db
          .insert(lessonsTable)
          .values({
            url_slug,
            chapter_id: chapter.id,
            title,
            slug: `${strSlug(title)}-${strRandom(4)}`,
            type: (data.type as string | undefined) ?? 'video',
            thumbnail: str('thumbnail'),
            content_url: str('content_url'),
            video_status: str('video_status'), // not in legacy (video-transcode job)
            video_upload_key: str('video_upload_key'),
            video_hls_path: str('video_hls_path'),
            video_hls_key: str('video_hls_key'),
            content_body: str('content_body'),
            duration_sec: int(data.duration_sec),
            sort_order: int(data.sort_order ?? (top ?? 0) + 1),
            is_free: phpBool(data.is_free ?? false),
            is_published: gate.is_published,
            publish_when_ready: gate.publish_when_ready,
            created_at: now,
            updated_at: now,
          })
          .returning(),
    );
    if (row.is_published) await publishChapterIfReady(this.db, chapter.id);
    return Object.assign(row, { missing: gate.missing });
  }

  /** Only keys present in data change; the slug stays stable. */
  async updateLesson(lesson: lessons, data: Data) {
    const keep = (k: keyof lessons) => (k in data ? data[k] : lesson[k]);
    const next = {
      title: data.title ?? lesson.title,
      type: data.type ?? lesson.type,
      thumbnail: keep('thumbnail'),
      content_url: keep('content_url'),
      video_status: keep('video_status'), // not in legacy (video-transcode job)
      video_upload_key: keep('video_upload_key'),
      video_hls_path: keep('video_hls_path'),
      video_hls_key: keep('video_hls_key'),
      content_body: keep('content_body'),
      duration_sec: int(data.duration_sec ?? lesson.duration_sec),
      sort_order: int(data.sort_order ?? lesson.sort_order),
      is_free: phpBool(data.is_free ?? false),
    };
    const gate = this.gateLesson(
      next as unknown as Parameters<typeof lessonMissing>[0],
      phpBool(data.is_published ?? false),
      lesson.is_published ? lessonMissing(lesson) : undefined,
    );
    const fields = dirtyFields(lesson, {
      ...next,
      is_published: gate.is_published,
      publish_when_ready: gate.publish_when_ready,
    });
    if (!Object.keys(fields).length)
      return Object.assign(lesson, { missing: gate.missing });
    const [row] = await this.db
      .update(lessonsTable)
      .set({ ...fields, updated_at: new Date() })
      .where(eq(lessonsTable.id, lesson.id))
      .returning();
    if (row.is_published) await publishChapterIfReady(this.db, row.chapter_id);
    return Object.assign(row, { missing: gate.missing });
  }

  async deleteLesson(lesson: lessons) {
    await this.db.delete(lessonsTable).where(eq(lessonsTable.id, lesson.id));
  }

  quizSubjects(user: users) {
    return this.db.query.subjects.findMany({
      where: this.subjectScope(user),
      orderBy: [asc(subjectsTable.name), asc(subjectsTable.id)],
    });
  }

  async createQuiz(author: users, data: Data) {
    const now = new Date();
    const [row] = await insertWithSlug(
      this.db,
      quizzesTable,
      quizzesTable.slug,
      data.title as string,
      SLUG_WORD.quiz,
      (slug) =>
        this.db
          .insert(quizzesTable)
          .values({
            slug,
            school_id: author.school_id,
            subject_id: id(data.subject_id),
            chapter_id: id(data.chapter_id),
            created_by: author.id,
            title: data.title as string,
            description:
              (data.description as string | null | undefined) ?? null,
            duration_min: int(data.duration_min ?? 15),
            total_marks: 0,
            pass_marks: int(data.pass_marks ?? 0),
            shuffle_questions: phpBool(data.shuffle_questions ?? true),
            // not in legacy (2026-11-29): no questions yet, so never published at creation.
            is_published: false,
            created_at: now,
            updated_at: now,
          })
          .returning(),
    );
    return row;
  }

  /** `$quiz->fill(collect($data)->only([...]))->save()`. */
  async updateQuiz(quiz: quizzes, data: Data) {
    const set: Data = {};
    for (const k of ['title', 'description'] as const)
      if (k in data) set[k] = data[k];
    for (const k of ['duration_min', 'pass_marks'] as const)
      if (k in data) set[k] = data[k] === null ? null : int(data[k]);
    for (const k of ['subject_id', 'chapter_id'] as const)
      if (k in data) set[k] = id(data[k]);
    if ('is_published' in data) set.is_published = phpBool(data.is_published);
    // not in legacy (2026-11-29): publishing needs a complete quiz (src/content/readiness.ts).
    if (set.is_published === true) {
      const missing = await this.quizMissingFor({
        ...quiz,
        ...(set as Partial<quizzes>),
      });
      const before = quiz.is_published ? await this.quizMissingFor(quiz) : null;
      if (
        missing.length &&
        !(before && missing.every((m) => before.includes(m)))
      )
        throw new ValidationFailed({ is_published: missing });
    }
    const fields = dirtyFields(quiz, set);
    if (!Object.keys(fields).length) return quiz;
    const [row] = await this.db
      .update(quizzesTable)
      .set({ ...fields, updated_at: new Date() })
      .where(eq(quizzesTable.id, quiz.id))
      .returning();
    return row;
  }

  /** ContentService::cleanOptions: drop blanks, keys from the original position (A, B, …). */
  private cleanOptions(options: unknown) {
    const clean: { key: string; text: string }[] = [];
    if (!options || typeof options !== 'object') return clean;
    for (const [i, opt] of Object.entries(options as Record<string, unknown>)) {
      if (typeof opt === 'string') {
        const text = opt.trim();
        if (text === '') continue;
        clean.push({ key: String.fromCharCode(65 + Number(i)), text });
      } else if (opt && typeof opt === 'object') {
        const o = opt as { key?: string; text?: unknown };
        const text = String((o.text as string | undefined) ?? '').trim();
        if (text === '') continue;
        clean.push({
          key: o.key ?? String.fromCharCode(65 + clean.length),
          text,
        });
      }
    }
    return clean;
  }

  async addQuestion(quiz: quizzes, data: Data) {
    const options = this.cleanOptions(data.options ?? []);
    // array_filter(array_map('trim', explode(',', …))): PHP drops '' and '0'.
    const correct = Array.isArray(data.correct_answer)
      ? (data.correct_answer as unknown[])
      : String((data.correct_answer as string | undefined) ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s !== '' && s !== '0');
    const [{ top }] = await this.db
      .select({ top: max(questionsTable.sort_order) })
      .from(questionsTable)
      .where(eq(questionsTable.quiz_id, quiz.id));
    const now = new Date();
    const [q] = await this.db
      .insert(questionsTable)
      .values({
        quiz_id: quiz.id,
        body: data.body as string,
        type: (data.type as string | undefined) ?? 'mcq',
        marks: int(data.marks ?? 1),
        options: phpJsonEncode(options),
        correct_answer: phpJsonEncode(correct),
        explanation: (data.explanation as string | null | undefined) ?? null,
        sort_order: int(data.sort_order ?? (top ?? 0) + 1),
        created_at: now,
        updated_at: now,
      })
      .returning();
    await this.recomputeQuizMarks(quiz.id);
    return q;
  }

  /** not in legacy (2026-11-29): what a quiz still needs before it can be published. */
  async quizMissingFor(
    quiz: Pick<
      quizzes,
      'id' | 'subject_id' | 'chapter_id' | 'duration_min' | 'pass_marks'
    >,
    without?: bigint,
  ) {
    const [qs, chapter] = await Promise.all([
      this.db.query.questions.findMany({
        where: eq(questionsTable.quiz_id, quiz.id),
        orderBy: [asc(questionsTable.sort_order), asc(questionsTable.id)],
      }),
      quiz.chapter_id
        ? this.db.query.chapters.findFirst({
            where: eq(chaptersTable.id, quiz.chapter_id),
            columns: { subject_id: true },
          })
        : null,
    ]);
    return quizMissing(
      quiz,
      qs.filter((x) => x.id !== without),
      chapter?.subject_id ?? null,
    );
  }

  async deleteQuestion(question: questions) {
    // not in legacy (2026-11-29): a published quiz must stay complete.
    const quiz = await this.db.query.quizzes.findFirst({
      where: eq(quizzesTable.id, question.quiz_id),
    });
    if (quiz?.is_published) {
      const missing = await this.quizMissingFor(quiz, question.id);
      if (missing.length)
        throw new ApiException(
          `Unpublish the quiz before removing this question: ${missing.join('; ')}.`,
          422,
          'quiz_incomplete',
        );
    }
    await this.db
      .delete(questionsTable)
      .where(eq(questionsTable.id, question.id));
    await this.recomputeQuizMarks(question.quiz_id);
  }

  private async recomputeQuizMarks(quizId: bigint) {
    const quiz = await this.db.query.quizzes.findFirst({
      where: eq(quizzesTable.id, quizId),
    });
    if (!quiz) return;
    const [sum] = await this.db
      .select({ marks: mySum(questionsTable.marks) })
      .from(questionsTable)
      .where(eq(questionsTable.quiz_id, quizId));
    const total = sum.marks ?? 0;
    const fields = dirtyFields(quiz, {
      total_marks: total,
      ...(quiz.pass_marks > total && { pass_marks: total }),
    });
    if (Object.keys(fields).length) {
      await this.db
        .update(quizzesTable)
        .set({ ...fields, updated_at: new Date() })
        .where(eq(quizzesTable.id, quizId));
    }
  }
}
