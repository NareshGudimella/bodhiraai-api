import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import { CurrentUser } from '../common/decorators/auth.decorators';
import { ok } from '../common/http/api-response';
import type { users } from '../db/types';
import { ContactVerificationService } from './contact-verification.service';

/** not in legacy (2026-12-06): verify the user's own email / phone (any role, optional). */
@Controller('me/verify')
export class ContactVerificationController {
  constructor(private readonly verification: ContactVerificationService) {}

  @Post('email/send')
  @HttpCode(200)
  async sendEmail(@CurrentUser() user: users) {
    return ok(
      await this.verification.send(user, 'email'),
      'Verification code sent.',
    );
  }

  @Post('email')
  @HttpCode(200)
  async confirmEmail(@CurrentUser() user: users, @Body() body: unknown) {
    const r = await this.verification.confirm(user, 'email', body);
    return ok({ user: r.user }, r.message);
  }

  @Post('phone/send')
  @HttpCode(200)
  async sendPhone(@CurrentUser() user: users) {
    return ok(
      await this.verification.send(user, 'phone'),
      'Verification code sent on WhatsApp.',
    );
  }

  @Post('phone')
  @HttpCode(200)
  async confirmPhone(@CurrentUser() user: users, @Body() body: unknown) {
    const r = await this.verification.confirm(user, 'phone', body);
    return ok({ user: r.user }, r.message);
  }
}
