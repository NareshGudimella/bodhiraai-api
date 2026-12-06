import { Global, Module } from '@nestjs/common';
import { CmsModule } from '../cms/cms.module';
import { NoticeMail } from './notice-mail.service';
import { PlanReminders } from './plan-reminders';

@Global()
@Module({
  imports: [CmsModule],
  providers: [NoticeMail, PlanReminders],
  exports: [NoticeMail],
})
export class NoticeMailModule {}
