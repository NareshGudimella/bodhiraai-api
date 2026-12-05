import { Inject, Injectable } from '@nestjs/common';
import {
  and,
  asc,
  count,
  desc,
  eq,
  inArray,
  isNull,
  or,
  type SQL,
} from 'drizzle-orm';
import { adminClasses, guardSameSchool } from '../admin/admin.service';
import { ValidationFailed } from '../common/http/api.exception';
import { phpBool } from '../common/http/eloquent';
import { forbidden, iso8601, modelNotFound } from '../common/http/laravel';
import { Role } from '../common/roles';
import { DB, type Db } from '../db/db';
import { containsCi } from '../db/helpers';
import {
  chapters,
  class_student,
  class_subject,
  classes,
  study_notes,
  subjects,
  users as usersTable,
} from '../db/schema';
import type { classes as Klass, study_notes as Note, users } from '../db/types';
import { NotificationService } from '../notification/notification.service';
import { signedFileUrl } from '../storage/file-url';
import { StorageService } from '../storage/storage.service';
import { sniff, type IncomingFile, type Kind } from '../storage/upload-rules';
import { storeOrReject } from '../storage/uploads';
import { classLabel, TeacherService } from '../teacher/teacher.service';

/*
 * not in legacy (2026-12-05): study notes (owner item 18). Teachers share files with the classes
 * they teach; admins and branch managers manage every note of their school (branch);
 * students read the published notes of their classes; parents read their children's.
 */

/** Allowed extensions per sniffed content type (the bytes must agree with the extension). */
const KIND_EXT: Partial<Record<Kind, string[]>> = {
  pdf: ['pdf'],
  ole: ['doc', 'ppt', 'xls'],
  zip: ['docx', 'pptx', 'xlsx'],
  jpeg: ['jpg', 'jpeg'],
  png: ['png'],
  webp: ['webp'],
};
export const NOTE_EXTENSIONS = Object.values(KIND_EXT).flatMap((e) => e ?? []);
const IMAGE_KINDS: Kind[] = ['jpeg', 'png', 'webp'];

export const NOTE_FILE_RULE = {
  field: 'file',
  kind: 'file' as const,
  maxKb: 51200,
};

const webUrl = (path: string) =>
  `${(process.env.WEB_URL ?? 'http://localhost:3000').replace(/\/$/, '')}${path}`;

const PER_PAGE = 20;

export interface NoteFilters {
  class_id?: string;
  subject_id?: string;
  chapter_id?: string;
  search?: string;
  status?: string;
  page?: string;
}

/** A positive integer query value, else undefined. */
const num = (v?: string) => (v && /^\d{1,18}$/.test(v) ? BigInt(v) : undefined);

@Injectable()
export class NotesService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly teachers: TeacherService,
    private readonly storage: StorageService,
    private readonly notifications: NotificationService,
  ) {}

  // ── Shape ──

  private select() {
    return this.db
      .select({
        note: study_notes,
        grade: classes.grade,
        section: classes.section,
        subject: subjects.name,
        chapter: chapters.title,
        creator: usersTable.name,
      })
      .from(study_notes)
      .innerJoin(classes, eq(classes.id, study_notes.class_id))
      .leftJoin(subjects, eq(subjects.id, study_notes.subject_id))
      .leftJoin(chapters, eq(chapters.id, study_notes.chapter_id))
      .leftJoin(usersTable, eq(usersTable.id, study_notes.created_by));
  }

  private resource(r: {
    note: Note;
    grade: string;
    section: string;
    subject: string | null;
    chapter: string | null;
    creator: string | null;
  }) {
    const n = r.note;
    return {
      id: n.id,
      public_id: n.public_id,
      title: n.title,
      description: n.description,
      class_id: n.class_id,
      class: classLabel(r),
      subject_id: n.subject_id,
      subject: r.subject,
      chapter_id: n.chapter_id,
      chapter: r.chapter,
      file_name: n.file_name,
      file_type: n.file_type,
      size: n.size,
      file_url: signedFileUrl(n.file), // security: private file, short-lived signed link
      is_published: n.is_published,
      created_by: r.creator,
      created_at: iso8601(n.created_at),
      updated_at: iso8601(n.updated_at),
    };
  }

  private filters(f: NoteFilters): SQL[] {
    const c = num(f.class_id);
    const s = num(f.subject_id);
    const ch = num(f.chapter_id);
    return [
      c ? eq(study_notes.class_id, c) : undefined,
      s ? eq(study_notes.subject_id, s) : undefined,
      ch ? eq(study_notes.chapter_id, ch) : undefined,
      f.search?.trim()
        ? or(
            containsCi(study_notes.title, f.search.trim()),
            containsCi(study_notes.description, f.search.trim()),
            containsCi(study_notes.file_name, f.search.trim()),
          )
        : undefined,
      f.status === 'published'
        ? eq(study_notes.is_published, true)
        : f.status === 'draft'
          ? eq(study_notes.is_published, false)
          : undefined,
    ].filter((x): x is SQL => !!x);
  }

  // ── Staff (teacher, institution admin, branch manager) ──

  private isTeacher = (u: users) => u.role === (Role.Teacher as string);

  /** The notes a staff user manages: a teacher's own in classes still taught; an admin's in the school (branch). */
  private async scope(user: users): Promise<SQL> {
    if (this.isTeacher(user))
      return and(
        eq(study_notes.created_by, user.id),
        inArray(study_notes.class_id, await this.teachers.classIdsFor(user)),
      )!;
    return inArray(
      study_notes.class_id,
      this.db
        .select({ id: classes.id })
        .from(classes)
        .where(adminClasses(user)),
    );
  }

  async list(user: users, f: NoteFilters) {
    const where = and(
      isNull(study_notes.deleted_at),
      await this.scope(user),
      ...this.filters(f),
    );
    const page = Math.max(1, Number(f.page) || 1);
    const rows = await this.select()
      .where(where)
      .orderBy(desc(study_notes.created_at), desc(study_notes.id))
      .limit(PER_PAGE)
      .offset((page - 1) * PER_PAGE);
    const [{ n }] = await this.db
      .select({ n: count() })
      .from(study_notes)
      .where(where);
    return {
      items: rows.map((r) => this.resource(r)),
      page,
      perPage: PER_PAGE,
      total: n,
    };
  }

  /** Classes, subjects and chapters the user may attach a note to (the upload form). */
  async options(user: users) {
    const rows: Klass[] = this.isTeacher(user)
      ? await this.teachers.classesTaught(user)
      : await this.db
          .select()
          .from(classes)
          .where(adminClasses(user))
          .orderBy(asc(classes.grade), asc(classes.section), asc(classes.id));
    const ids = rows.map((c) => c.id);
    const links = ids.length
      ? await this.db
          .select({
            class_id: class_subject.class_id,
            id: subjects.id,
            name: subjects.name,
          })
          .from(class_subject)
          .innerJoin(subjects, eq(subjects.id, class_subject.subject_id))
          .where(
            and(
              inArray(class_subject.class_id, ids),
              this.isTeacher(user)
                ? eq(class_subject.teacher_id, user.id)
                : undefined,
            ),
          )
          .orderBy(asc(subjects.name), asc(subjects.id))
      : [];
    const subjectIds = [...new Set(links.map((l) => l.id))];
    const chs = subjectIds.length
      ? await this.db
          .select({
            id: chapters.id,
            title: chapters.title,
            subject_id: chapters.subject_id,
          })
          .from(chapters)
          .where(inArray(chapters.subject_id, subjectIds))
          .orderBy(asc(chapters.sort_order), asc(chapters.id))
      : [];
    return rows.map((c) => ({
      id: c.id,
      label: classLabel(c),
      subjects: links
        .filter((l) => l.class_id === c.id)
        .map((l) => ({
          id: l.id,
          name: l.name,
          chapters: chs
            .filter((x) => x.subject_id === l.id)
            .map((x) => ({ id: x.id, title: x.title })),
        })),
    }));
  }

  /** Route binding (404), then ownership (403). */
  async own(user: users, id: bigint) {
    const n = await this.db.query.study_notes.findFirst({
      where: and(eq(study_notes.id, id), isNull(study_notes.deleted_at)),
    });
    if (!n) throw modelNotFound('StudyNote', id);
    if (this.isTeacher(user)) {
      const c = await this.teachers.findClass(n.class_id);
      if (
        n.created_by !== user.id ||
        !(await this.teachers.teachesClass(user, c))
      )
        throw forbidden();
    } else guardSameSchool(user, n);
    return n;
  }

  async show(user: users, id: bigint) {
    const n = await this.own(user, id);
    return this.resource(
      (await this.select().where(eq(study_notes.id, n.id)))[0],
    );
  }

  /** 403 unless the user may add notes to the class (teacher: teaches it; admin: school/branch). */
  async guardClass(user: users, c: Klass) {
    if (this.isTeacher(user)) return this.teachers.guardClass(user, c);
    guardSameSchool(user, c);
  }

  /** 422 unless the subject belongs to the class (a teacher: and is taught by them) and the chapter to the subject. */
  async guardTargets(
    user: users,
    classId: bigint,
    subjectId: bigint | null,
    chapterId: bigint | null,
  ) {
    if (subjectId === null && chapterId !== null)
      throw ValidationFailed.field(
        'chapter_id',
        'Choose a subject for the chapter.',
      );
    if (subjectId === null) return;
    const link = await this.db.query.class_subject.findFirst({
      where: and(
        eq(class_subject.class_id, classId),
        eq(class_subject.subject_id, subjectId),
        this.isTeacher(user)
          ? eq(class_subject.teacher_id, user.id)
          : undefined,
      ),
      columns: { id: true },
      orderBy: [asc(class_subject.id)],
    });
    if (!link)
      throw ValidationFailed.field(
        'subject_id',
        'The selected subject is invalid.',
      );
    if (chapterId === null) return;
    const ch = await this.db.query.chapters.findFirst({
      where: and(
        eq(chapters.id, chapterId),
        eq(chapters.subject_id, subjectId),
      ),
      columns: { id: true },
    });
    if (!ch)
      throw ValidationFailed.field(
        'chapter_id',
        'The selected chapter is invalid.',
      );
  }

  /** Type check (extension agrees with the bytes) and private store. Returns the stored value and file facts. */
  async storeFile(file: IncomingFile, classId: bigint) {
    const ext = (file.originalname.split('.').pop() ?? '').toLowerCase();
    const kind = sniff(file.buffer);
    if (!file.originalname.includes('.') || !KIND_EXT[kind]?.includes(ext))
      throw ValidationFailed.field(
        'file',
        `The file field must be a file of type: ${NOTE_EXTENSIONS.join(', ')}.`,
      );
    const stored = await storeOrReject('file', () =>
      this.storage.store(
        file,
        IMAGE_KINDS.includes(kind) ? 'image' : 'doc',
        `notes/${classId}`,
        { private: true },
      ),
    );
    return {
      file: stored,
      file_name: file.originalname.replace(/^.*[\\/]/, '').slice(0, 255),
      file_type: ext === 'jpeg' ? 'jpg' : ext,
      size: file.size,
    };
  }

  async create(
    user: users,
    c: Klass,
    data: Record<string, unknown>,
    stored: Awaited<ReturnType<NotesService['storeFile']>>,
  ) {
    const now = new Date();
    const [n] = await this.db
      .insert(study_notes)
      .values({
        school_id: c.school_id,
        branch_id: c.branch_id,
        class_id: c.id,
        subject_id:
          data.subject_id == null ? null : BigInt(data.subject_id as string),
        chapter_id:
          data.chapter_id == null ? null : BigInt(data.chapter_id as string),
        title: data.title as string,
        description: (data.description as string | null | undefined) ?? null,
        ...stored,
        created_by: user.id,
        // Published unless the form says otherwise.
        is_published:
          data.is_published === undefined ? true : phpBool(data.is_published),
        created_at: now,
        updated_at: now,
      })
      .returning();
    if (n.is_published) await this.notifyPublished(n);
    return this.show(user, n.id);
  }

  async update(
    user: users,
    n: Note,
    data: Record<string, unknown>,
    stored?: Awaited<ReturnType<NotesService['storeFile']>>,
  ) {
    const subjectId =
      'subject_id' in data
        ? data.subject_id == null
          ? null
          : BigInt(data.subject_id as string)
        : n.subject_id;
    // A new subject drops the old chapter unless one is sent.
    const chapterId =
      'chapter_id' in data
        ? data.chapter_id == null
          ? null
          : BigInt(data.chapter_id as string)
        : subjectId === n.subject_id
          ? n.chapter_id
          : null;
    await this.guardTargets(user, n.class_id, subjectId, chapterId);
    const publish =
      'is_published' in data ? phpBool(data.is_published) : n.is_published;
    const [row] = await this.db
      .update(study_notes)
      .set({
        subject_id: subjectId,
        chapter_id: chapterId,
        ...('title' in data && { title: data.title as string }),
        ...('description' in data && {
          description: data.description as string | null,
        }),
        ...stored,
        is_published: publish,
        updated_at: new Date(),
      })
      .where(eq(study_notes.id, n.id))
      .returning();
    if (stored) await this.storage.delete(n.file);
    if (publish && !n.is_published) await this.notifyPublished(row);
    return this.show(user, n.id);
  }

  /** Soft delete: the row stays (deleted_at), the file is kept so it can be restored. */
  async remove(n: Note) {
    await this.db
      .update(study_notes)
      .set({ deleted_at: new Date(), updated_at: new Date() })
      .where(eq(study_notes.id, n.id));
  }

  private async notifyPublished(n: Note) {
    const students = await this.db.query.class_student.findMany({
      where: eq(class_student.class_id, n.class_id),
      orderBy: [asc(class_student.student_id), asc(class_student.id)],
      columns: { student_id: true },
    });
    await this.notifications.notifyMany(
      students.map((s) => s.student_id),
      'StudyNotePublished',
      {
        type: 'note.published',
        icon: '📒',
        title: 'New study note',
        body: n.title,
        meta: {
          note_id: Number(n.id),
          class_id: Number(n.class_id),
          subject_id: n.subject_id === null ? null : Number(n.subject_id),
        },
        url: webUrl('/app/notes'),
      },
    );
  }

  // ── Students and parents (read only, published, not deleted) ──

  /** Published notes of the student's classes, newest first (at most 500: grouping happens on the client). */
  async forStudent(student: users, f: NoteFilters) {
    const classIds = (
      await this.db.query.class_student.findMany({
        where: eq(class_student.student_id, student.id),
        columns: { class_id: true },
        orderBy: [asc(class_student.id)],
      })
    ).map((r) => r.class_id);
    const rows = await this.select()
      .where(
        and(
          isNull(study_notes.deleted_at),
          eq(study_notes.is_published, true),
          inArray(study_notes.class_id, classIds),
          ...this.filters({ ...f, class_id: undefined, status: undefined }),
        ),
      )
      .orderBy(desc(study_notes.created_at), desc(study_notes.id))
      .limit(500);
    return { classIds, items: rows.map((r) => this.resource(r)) };
  }

  /** One published note of the student's classes (fresh signed link); 404 / 403 like an assignment. */
  async studentNote(student: users, id: bigint) {
    const n = await this.db.query.study_notes.findFirst({
      where: and(eq(study_notes.id, id), isNull(study_notes.deleted_at)),
    });
    if (!n) throw modelNotFound('StudyNote', id);
    const mine = await this.db.query.class_student.findFirst({
      where: and(
        eq(class_student.student_id, student.id),
        eq(class_student.class_id, n.class_id),
      ),
      columns: { id: true },
      orderBy: [asc(class_student.id)],
    });
    if (!n.is_published || !mine) throw forbidden();
    return this.resource(
      (await this.select().where(eq(study_notes.id, n.id)))[0],
    );
  }
}
