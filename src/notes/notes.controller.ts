import {
  Body,
  Controller,
  Delete,
  Get,
  Inject,
  Param,
  Post,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { RateLimit } from '../common/decorators/rate-limit';
import { CurrentUser, Roles } from '../common/decorators/auth.decorators';
import { ok, paginated } from '../common/http/api-response';
import { ValidationFailed } from '../common/http/api.exception';
import { routeId } from '../common/http/laravel';
import { Role } from '../common/roles';
import { DB, type Db } from '../db/db';
import type { users } from '../db/types';
import { ParentService } from '../parent/parent.service';
import { SubscribedGuard } from '../student/subscribed.guard';
import type { IncomingFile } from '../storage/upload-rules';
import { uploadOptions, validateWithFile } from '../storage/uploads';
import { TeacherService } from '../teacher/teacher.service';
import {
  NOTE_FILE_RULE,
  NotesService,
  type NoteFilters,
} from './notes.service';

const RULES = {
  class_id: ['required', 'exists:classes,id'],
  subject_id: ['nullable', 'exists:subjects,id'],
  chapter_id: ['nullable', 'exists:chapters,id'],
  title: ['required', 'string', 'max:160'],
  description: ['nullable', 'string', 'max:5000'],
  is_published: ['nullable', 'boolean'],
};

/** not in legacy (2026-12-05): /api/v1/notes — study notes for teachers, institution admins and branch managers. */
@Controller('notes')
@Roles(Role.Teacher, Role.Admin, Role.BranchManager)
export class NotesController {
  constructor(
    private readonly notes: NotesService,
    private readonly teachers: TeacherService,
    @Inject(DB) private readonly db: Db,
  ) {}

  @Get('options')
  async options(@CurrentUser() user: users) {
    return ok(await this.notes.options(user));
  }

  @Get()
  async index(@CurrentUser() user: users, @Query() q: NoteFilters) {
    return paginated(await this.notes.list(user, q));
  }

  @Get(':note')
  async show(@CurrentUser() user: users, @Param('note') raw: string) {
    return ok(await this.notes.show(user, routeId(raw, 'StudyNote')));
  }

  /** Multipart: `file` (pdf, doc(x), ppt(x), xls(x), jpg/png/webp; documents 50 MB, images 10 MB) plus the fields above. */
  @Post()
  @RateLimit(20, 'user') // not in legacy (2026-12-05): counted before the upload is buffered
  @UseInterceptors(FileInterceptor('file', uploadOptions(55)))
  async create(
    @CurrentUser() user: users,
    @Body() body: unknown,
    @UploadedFile() file?: IncomingFile,
  ) {
    const data = await validateWithFile(
      this.db,
      body,
      RULES,
      file,
      NOTE_FILE_RULE,
    );
    if (!file)
      throw ValidationFailed.field('file', 'The file field is required.');
    const c = await this.teachers.findClass(BigInt(data.class_id as string));
    await this.notes.guardClass(user, c);
    await this.notes.guardTargets(
      user,
      c.id,
      data.subject_id == null ? null : BigInt(data.subject_id as string),
      data.chapter_id == null ? null : BigInt(data.chapter_id as string),
    );
    const stored = await this.notes.storeFile(file, c.id);
    return ok(await this.notes.create(user, c, data, stored), 'Note uploaded.');
  }

  /** Edit (POST because it is multipart): any field; a new `file` replaces the old one. The class cannot change. */
  @Post(':note')
  @RateLimit(20, 'user')
  @UseInterceptors(FileInterceptor('file', uploadOptions(55)))
  async update(
    @CurrentUser() user: users,
    @Param('note') raw: string,
    @Body() body: unknown,
    @UploadedFile() file?: IncomingFile,
  ) {
    const n = await this.notes.own(user, routeId(raw, 'StudyNote'));
    // Partial edit: every field optional, the class cannot change.
    const rules = { ...RULES, title: ['string', 'max:160'] };
    delete (rules as Record<string, unknown>).class_id;
    const data = await validateWithFile(
      this.db,
      body,
      rules,
      file,
      NOTE_FILE_RULE,
    );
    const stored = file
      ? await this.notes.storeFile(file, n.class_id)
      : undefined;
    return ok(await this.notes.update(user, n, data, stored), 'Note updated.');
  }

  @Delete(':note')
  async remove(@CurrentUser() user: users, @Param('note') raw: string) {
    await this.notes.remove(
      await this.notes.own(user, routeId(raw, 'StudyNote')),
    );
    return ok(null, 'Note deleted.');
  }
}

/** not in legacy (2026-12-05): /api/v1/student/notes — published notes of the student's classes. */
@Controller('student/notes')
@Roles(Role.Student)
@UseGuards(SubscribedGuard)
export class StudentNotesController {
  constructor(private readonly notes: NotesService) {}

  @Get()
  async index(@CurrentUser() user: users, @Query() q: NoteFilters) {
    return ok((await this.notes.forStudent(user, q)).items);
  }

  @Get(':note')
  async show(@CurrentUser() user: users, @Param('note') raw: string) {
    return ok(await this.notes.studentNote(user, routeId(raw, 'StudyNote')));
  }
}

/** not in legacy (2026-12-05): /api/v1/parent/children/:student/notes — a child's published notes. */
@Controller('parent/children/:student/notes')
@Roles(Role.Parent)
export class ParentNotesController {
  constructor(
    private readonly notes: NotesService,
    private readonly parents: ParentService,
  ) {}

  @Get()
  async index(
    @CurrentUser() user: users,
    @Param('student') raw: string,
    @Query() q: NoteFilters,
  ) {
    const child = await this.parents.findStudent(routeId(raw, 'User'));
    await this.parents.guardChild(user, child);
    return ok((await this.notes.forStudent(child, q)).items);
  }
}
