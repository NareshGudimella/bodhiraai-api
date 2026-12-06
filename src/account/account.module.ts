import { SignupAuthController, SignupController } from './signup.controller';
import { SignupService } from './signup.service';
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
    SignupAuthController,
    SignupController,
  ],
  providers: [ContactVerificationService, SignupService],
})
export class AccountModule {}
