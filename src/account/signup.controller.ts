import { Body, Controller, Get, HttpCode, Post } from '@nestjs/common';
import { phoneKey } from '../auth/auth.service';
import { LoginAudit } from '../auth/login-audit.service';
import {
  CurrentUser,
  Public,
  Roles,
} from '../common/decorators/auth.decorators';
import { Client, type ClientInfo } from '../common/decorators/client.decorator';
import { LIMITS, RateLimit } from '../common/decorators/rate-limit';
import { ok } from '../common/http/api-response';
import { RateLimiter } from '../common/rate-limiter';
import { Role } from '../common/roles';
import type { users } from '../db/types';
import { SignupService } from './signup.service';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** The contact a sign-up request names, as one rate-limit key. */
const contactKey = (body: unknown) => {
  const b = (body ?? {}) as Record<string, unknown>;
  if (typeof b.email === 'string' && b.email.trim())
    return b.email.trim().toLowerCase();
  return typeof b.phone === 'string' ? phoneKey(b.phone) : '';
};

/** not in legacy (2026-12-06): steps 1 and 2 of the stepped sign-up (signup.service.ts). */
@Controller('auth/signup')
export class SignupAuthController {
  constructor(
    private readonly signup: SignupService,
    private readonly limiter: RateLimiter,
    private readonly loginAudit: LoginAudit,
  ) {}

  @Public()
  @RateLimit(LIMITS.auth)
  @Post('start')
  @HttpCode(200)
  async start(@Body() body: unknown, @Client() client: ClientInfo) {
    // security: not in legacy: new accounts per IP (the code itself is limited per account).
    await this.limiter.hit('signup-start-ip', client.ip ?? '', 20, HOUR);
    return ok(await this.signup.start(body), 'Verification code sent.');
  }

  @Public()
  @RateLimit(LIMITS.auth)
  @Post('verify')
  @HttpCode(200)
  async verify(@Body() body: unknown, @Client() client: ClientInfo) {
    // security: per contact as well as per IP, like otp/verify (the code also dies after 5 wrong tries).
    await this.limiter.hit('signup-verify', contactKey(body), 10, 10 * MINUTE);
    const b = (body ?? {}) as Record<string, unknown>;
    const device = typeof b.device === 'string' ? b.device : undefined;
    return ok(
      await this.loginAudit.attempt(
        'otp',
        client,
        { identifier: contactKey(body), device },
        () => this.signup.verify(body, device),
      ),
      'Verified.',
    );
  }
}

/** not in legacy (2026-12-06): steps 3 to 7, signed in (the session from step 2). */
@Controller('me/signup')
@Roles(Role.Student)
export class SignupController {
  constructor(private readonly signup: SignupService) {}

  @Get()
  async show(@CurrentUser() user: users) {
    return ok(await this.signup.show(user));
  }

  @Post('contact')
  @HttpCode(200)
  async contact(@CurrentUser() user: users, @Body() body: unknown) {
    return ok(
      await this.signup.contactSend(user, body),
      'Verification code sent.',
    );
  }

  @Post('contact/verify')
  @HttpCode(200)
  async contactVerify(@CurrentUser() user: users, @Body() body: unknown) {
    return ok(await this.signup.contactVerify(user, body), 'Verified.');
  }

  @Post('contact/skip')
  @HttpCode(200)
  async contactSkip(@CurrentUser() user: users) {
    return ok(await this.signup.contactSkip(user));
  }

  @Post('password')
  @HttpCode(200)
  async password(@CurrentUser() user: users, @Body() body: unknown) {
    return ok(await this.signup.password(user, body), 'Password set.');
  }

  @Post('profile')
  @HttpCode(200)
  async profile(@CurrentUser() user: users, @Body() body: unknown) {
    return ok(await this.signup.profile(user, body), 'Saved.');
  }

  @Post('details')
  @HttpCode(200)
  async details(@CurrentUser() user: users, @Body() body: unknown) {
    return ok(await this.signup.details(user, body), 'Saved.');
  }

  @Post('plan')
  @HttpCode(200)
  async plan(@CurrentUser() user: users, @Body() body: unknown) {
    const { result, message } = await this.signup.plan(user, body);
    return ok(result, message);
  }
}
