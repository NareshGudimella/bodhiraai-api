import { Global, Module } from '@nestjs/common';
import { NotificationController } from './notification.controller';
import { PushService } from './push.service';
import { NotificationService } from './notification.service';

@Global()
@Module({
  controllers: [NotificationController],
  providers: [NotificationService, PushService],
  exports: [NotificationService],
})
export class NotificationModule {}
