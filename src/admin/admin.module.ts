import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { CmsModule } from '../cms/cms.module';
import { TeacherModule } from '../teacher/teacher.module';
import { LiveClassModule } from '../live-class/live-class.module';
import { AdminContentService } from './admin-content.service';
import { DirectStudentsController } from './direct-students.controller';
import { BranchesController } from './branches.controller';
import {
  BrandingController,
  SchoolLoginBrandingController,
} from './branding.controller';
import { InstitutionController } from './institution.controller';
import { StudentImportController } from './student-import.controller';
import { StudentImportService } from './student-import.service';
import { BranchesService } from './branches.service';
import { AdminController } from './admin.controller';
import { AdminService } from './admin.service';
import { SchoolWebController } from './school-web.controller';

import { UserPasswordResetController } from './user-password-reset.controller';
import { UserPasswordResetService } from './user-password-reset.service';

@Module({
  imports: [TeacherModule, AuthModule, LiveClassModule, CmsModule],
  controllers: [
    AdminController,
    SchoolWebController,
    BranchesController,
    InstitutionController,
    BrandingController,
    SchoolLoginBrandingController,
    StudentImportController,
    DirectStudentsController,
    UserPasswordResetController,
  ],
  providers: [
    AdminService,
    AdminContentService,
    BranchesService,
    StudentImportService,
    UserPasswordResetService,
  ],
  exports: [AdminContentService, AdminService, BranchesService],
})
export class AdminModule {}
