import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerModule } from '@nestjs/throttler';
import { redisThrottlerStorage } from './common/http/redis-throttler-storage';
import { AccountModule } from './account/account.module';
import { AdminModule } from './admin/admin.module';
import { AiModule } from './ai/ai.module';
import { AuthModule } from './auth/auth.module';
import { BillingModule } from './billing/billing.module';
import { ChatModule } from './chat/chat.module';
import { CmsModule } from './cms/cms.module';
import { RateLimiterModule } from './common/rate-limiter';
import { SchoolPaymentGuard } from './common/guards/school-payment.guard';
import { PasswordChangeGuard } from './common/guards/password-change.guard';
import { RouteBindingGuard } from './common/guards/route-binding.guard';
import { RolesGuard } from './common/guards/roles.guard';
import { TokenAuthGuard } from './common/guards/token-auth.guard';
import { TransformRequestMiddleware } from './common/http/transform-request.middleware';
import { HealthController } from './health/health.controller';
import { JobsModule } from './jobs/jobs.service';
import { LiveClassModule } from './live-class/live-class.module';
import { MailModule } from './mail/mail.module';
import { NoticeMailModule } from './mail/notice-mail.module';
import { NotesModule } from './notes/notes.module';
import { NotificationModule } from './notification/notification.module';
import { ParentModule } from './parent/parent.module';
import { DbModule } from './db/db.module';
import { StorageModule } from './storage/storage.module';
import { SuperModule } from './super/super.module';
import { ContentModule } from './content/content.module';
import { StudentModule } from './student/student.module';
import { TeacherModule } from './teacher/teacher.module';
import { VideoModule } from './video/video.module';
import { IntegrationsModule } from './integrations/integrations.module';
import { ReportsModule } from './reports/reports.module';

@Module({
  imports: [
    // Storage/config for @RateLimit(). Nothing is limited unless a route opts in.
    // Counters live in Redis when REDIS_URL is set (several instances), else in memory.
    ThrottlerModule.forRootAsync({
      useFactory: () => ({
        throttlers: [{ ttl: 60_000, limit: 60 }],
        storage: redisThrottlerStorage() ?? undefined,
      }),
    }),
    RateLimiterModule,
    DbModule,
    IntegrationsModule,
    JobsModule,
    StorageModule,
    MailModule,
    NoticeMailModule,
    NotificationModule,
    AuthModule,
    StudentModule,
    AiModule,
    LiveClassModule,
    TeacherModule,
    NotesModule,
    ParentModule,
    ChatModule,
    AccountModule,
    AdminModule,
    SuperModule,
    ContentModule,
    BillingModule,
    CmsModule,
    VideoModule,
    ReportsModule,
  ],
  controllers: [HealthController],
  providers: [
    // Order matters: authenticate → authorize role. Rate limits are per route.
    { provide: APP_GUARD, useClass: TokenAuthGuard },
    // not in legacy (2026-12-06): a temporary password must be changed first.
    { provide: APP_GUARD, useClass: PasswordChangeGuard },
    // not in legacy (2026-12-19): an institution that hasn't paid can only pay.
    { provide: APP_GUARD, useClass: SchoolPaymentGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
    // Last: slugs and public ids in route params become ids for everything after.
    { provide: APP_GUARD, useClass: RouteBindingGuard },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    // Runs after body parsing, before guards and validation (Laravel's global middleware).
    consumer.apply(TransformRequestMiddleware).forRoutes('*path');
  }
}
