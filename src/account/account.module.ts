import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { AccountController } from './account.controller';
import { ContactVerificationController } from './contact-verification.controller';
import { ContactVerificationService } from './contact-verification.service';
import { DevicesController } from './devices.controller';
import { OnboardingController } from './onboarding.controller';

@Module({
  imports: [AuthModule],
  controllers: [
    AccountController,
    OnboardingController,
    ContactVerificationController,
    DevicesController,
  ],
  providers: [ContactVerificationService],
})
export class AccountModule {}
