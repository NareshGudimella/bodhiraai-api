import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { AccountController } from './account.controller';
import { OnboardingController } from './onboarding.controller';

@Module({
  imports: [AuthModule],
  controllers: [AccountController, OnboardingController],
})
export class AccountModule {}
