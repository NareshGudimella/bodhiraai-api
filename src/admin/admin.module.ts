import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { CmsModule } from '../cms/cms.module';
import { TeacherModule } from '../teacher/teacher.module';
import { LiveClassModule } from '../live-class/live-class.module';
import { AdminContentService } from './admin-content.service';
import { DirectStudentsController } from './direct-students.controller';
import { BranchesController } from './branches.controller';
import { InstitutionController } from './institution.controller';
import { StudentImportController } from './student-import.controller';
import { StudentImportService } from './student-import.service';
import { BranchesService } from './branches.service';
import { AdminController } from './admin.controller';
import { AdminService } from './admin.service';
import { SchoolWebController } from './school-web.controller';

@Module({
  imports: [TeacherModule, AuthModule, LiveClassModule, CmsModule],
  controllers: [
    AdminController,
    SchoolWebController,
    BranchesController,
    InstitutionController,
    StudentImportController,
    DirectStudentsController,
  ],
  providers: [
    AdminService,
    AdminContentService,
    BranchesService,
    StudentImportService,
  ],
  exports: [AdminContentService, AdminService, BranchesService],
})
export class AdminModule {}
