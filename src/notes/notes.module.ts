import { Module } from '@nestjs/common';
import { ParentModule } from '../parent/parent.module';
import { StudentModule } from '../student/student.module';
import { TeacherModule } from '../teacher/teacher.module';
import {
  NotesController,
  ParentNotesController,
  StudentNotesController,
} from './notes.controller';
import { NotesService } from './notes.service';

/** not in legacy (2026-12-05): study notes. */
@Module({
  imports: [TeacherModule, ParentModule, StudentModule],
  controllers: [NotesController, StudentNotesController, ParentNotesController],
  providers: [NotesService],
})
export class NotesModule {}
