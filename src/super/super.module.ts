import { Module } from '@nestjs/common';
import { AdminModule } from '../admin/admin.module';
import { AiModule } from '../ai/ai.module';
import { AuthModule } from '../auth/auth.module';
import { CmsModule } from '../cms/cms.module';
import { ContentModule } from '../content/content.module';
import { VideoModule } from '../video/video.module';
import { CatalogueController } from './catalogue.controller';
import { ImpersonationController } from './impersonation.controller';
import { IntegrationsController } from './integrations.controller';
import {
  AuditLogsController,
  LoginActivityController,
} from './login-activity.controller';
import { MailSettingsController } from './mail-settings.controller';
import { PaymentStatusController } from './payment-status.controller';
import { ReferralsController } from './referrals.controller';
import { SchoolBranchesController } from './school-branches.controller';
import { SignupModeController } from './signup-mode.controller';
import { SchoolAdminsController } from './school-admins.controller';
import { SchoolAdminsService } from './school-admins.service';
import { StaffController } from './staff.controller';
import { SuperController } from './super.controller';
import { SuperService } from './super.service';
import { VideoProcessingController } from './video-processing.controller';

@Module({
  imports: [
    AdminModule,
    ContentModule,
    CmsModule,
    AuthModule,
    AiModule,
    VideoModule,
  ],
  controllers: [
    SuperController,
    SignupModeController,
    CatalogueController,
    MailSettingsController,
    IntegrationsController,
    ImpersonationController,
    SchoolAdminsController,
    SchoolBranchesController,
    ReferralsController,
    PaymentStatusController,
    StaffController,
    VideoProcessingController,
    LoginActivityController,
    AuditLogsController,
  ],
  providers: [SuperService, SchoolAdminsService],
})
export class SuperModule {}
