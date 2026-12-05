import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  UseFilters,
} from '@nestjs/common';
import { iso8601, modelNotFound, routeId } from '../common/http/laravel';
import type { users } from '../db/types';
import {
  CurrentTokenId,
  CurrentUser,
  Public,
} from '../common/decorators/auth.decorators';
import { ok } from '../common/http/api-response';
import { ApiException } from '../common/http/api.exception';
import { LIMITS, RateLimit } from '../common/decorators/rate-limit';
import { Client, type ClientInfo } from '../common/decorators/client.decorator';
import { RateLimiter } from '../common/rate-limiter';
import { AuthService, detectField, phoneKey } from './auth.service';
import { normalizePhone } from '../common/http/rules';
import { PasswordResetService } from './password-reset.service';
import {
  LoginDto,
  RegisterDto,
  SendOtpDto,
  VerifyOtpDto,
} from './dto/auth.dto';
import { TokenService } from './token.service';
import { StudentInviteService } from './student-invite.service';
import { WebHandoffService } from './web-handoff.service';
import { LoginAudit, LoginRateLimitAudit } from './login-audit.service';

/**
 * The per-account login counter's key: a phone counts as the number the lookup uses
 * (`+91 98765-43210` and `9876543210` are one account), anything else trimmed and
 * case-folded. security: not in legacy (2026-12-05: formats used to count separately).
 */
export const loginKey = (identifier: string) =>
  detectField(identifier) === 'phone'
    ? phoneKey(normalizePhone(identifier))
    : identifier.trim().toLowerCase();

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** /api/v1/auth/* — same contract as api.md §3. */
@Controller('auth')
@UseFilters(LoginRateLimitAudit)
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly tokens: TokenService,
    private readonly resets: PasswordResetService,
    private readonly handoff: WebHandoffService,
    private readonly limiter: RateLimiter,
    private readonly invites: StudentInviteService,
    private readonly loginAudit: LoginAudit,
  ) {}

  /**
   * Forgot-password (legacy PasswordResetController::sendLink). The link was
   * sent: 200 with the status. An unknown address or a repeat request within a
   * minute: 422 with the status under `email`, as Laravel answers JSON callers
   * (the legacy web form flashed every outcome as a status; the mobile app needs
   * to tell them apart).
   */
  @Public()
  @RateLimit(LIMITS.auth)
  @Post('password/forgot')
  @HttpCode(200)
  async forgotPassword(@Body() body: unknown) {
    // security: not in legacy — always 200 with the same message (see sendLink).
    return ok(null, await this.resets.sendLink(body));
  }

  /** Web reset-password (legacy PasswordResetController::update). Failures are an `email` error (422). */
  @Public()
  @RateLimit(LIMITS.auth)
  @Post('password/reset')
  @HttpCode(200)
  async resetPassword(@Body() body: unknown, @Client() client: ClientInfo) {
    return ok(null, await this.resets.reset(body, client));
  }

  /** not in legacy (2026-12-05): who an invite link is for, without using it. */
  @Public()
  @RateLimit(LIMITS.auth)
  @Post('invite/peek')
  @HttpCode(200)
  async peekInvite(@Body() body: unknown) {
    return ok(await this.invites.peek(body));
  }

  /** not in legacy (2026-12-05): sets the invited student's password; answers like login. */
  @Public()
  @RateLimit(LIMITS.auth)
  @Post('invite/accept')
  @HttpCode(200)
  async acceptInvite(@Body() body: unknown, @Client() client: ClientInfo) {
    const device = (body as { device?: unknown } | null)?.device;
    return ok(
      await this.loginAudit.attempt(
        'invite',
        client,
        { device: typeof device === 'string' ? device : null },
        () => this.invites.accept(body),
      ),
      'Logged in.',
    );
  }

  @Public()
  @RateLimit(LIMITS.auth)
  @Post('register')
  async register(@Body() dto: RegisterDto) {
    const { result, message } = await this.auth.register(dto);
    return ok(result, message);
  }

  /** Data for the B2C sign-up form (legacy web `GET /register/student`). */
  @Public()
  @Get('register/student')
  async studentSignupOptions(
    @Query('plan') plan: unknown,
    @Query('cycle') cycle: unknown,
  ) {
    return ok(await this.auth.studentSignupOptions(plan, cycle));
  }

  /** B2C sign-up (legacy web `POST /register/student`): account, trial, token. */
  @Public()
  @RateLimit(LIMITS.auth)
  @Post('register/student')
  async registerStudent(@Body() body: unknown) {
    const { result, message } = await this.auth.registerStudent(body);
    return ok(result, message);
  }

  @Public()
  @RateLimit(LIMITS.auth)
  @Post('login')
  @HttpCode(200)
  async login(@Body() dto: LoginDto, @Client() client: ClientInfo) {
    // security: not in legacy: per account as well as per IP (the route limit above), so
    // password guesses spread over many addresses still stop. Counted before the lookup for
    // any identifier, so the 429 doesn't tell whether the account exists.
    await this.limiter.hit(
      'login-id',
      loginKey(dto.identifier),
      10,
      15 * MINUTE,
    );
    return ok(
      await this.loginAudit.attempt(
        dto.school ? 'school_page' : 'password',
        client,
        { identifier: dto.identifier, device: dto.device },
        () => this.auth.login(dto),
      ),
      'Logged in.',
    );
  }

  // The OTP routes check that OTP is available (otpDelivery) before they count against the
  // extra limits below (a disabled feature answers 503 without touching state).
  @Public()
  @RateLimit(LIMITS.otp, 'phone')
  @Post('otp/send')
  @HttpCode(200)
  async sendOtp(@Body() dto: SendOtpDto, @Client() client: ClientInfo) {
    await this.auth.assertOtpEnabled();
    // security: not in legacy: also per IP and per normalised phone per hour
    // (the route limit above is per raw phone string, 3 a minute).
    await this.limiter.hit('otp-send-ip', client.ip ?? '', 20, HOUR);
    await this.limiter.hit('otp-send-phone', phoneKey(dto.phone), 10, HOUR);
    // security: not in legacy: and 5 a day per phone (a send used to reset the wrong-code counter).
    await this.limiter.hit('otp-send-day', phoneKey(dto.phone), 5, DAY);
    return ok(await this.auth.sendOtp(dto), 'OTP sent.');
  }

  @Public()
  @RateLimit(LIMITS.auth)
  @Post('otp/verify')
  @HttpCode(200)
  async verifyOtp(@Body() dto: VerifyOtpDto, @Client() client: ClientInfo) {
    await this.auth.assertOtpEnabled();
    // security: not in legacy: per phone as well as per IP (the route limit above),
    // so guesses spread over many addresses still stop.
    await this.limiter.hit(
      'otp-verify-phone',
      phoneKey(dto.phone),
      10,
      10 * MINUTE,
    );
    // security: not in legacy: the phone locks for 24 h after 10 wrong codes. Every attempt
    // is counted before the code is checked (so parallel guesses each count, and unknown
    // phones answer the same 429); a correct code uses a slot too, at most 5 a day (sends).
    await this.limiter.hit('otp-wrong', phoneKey(dto.phone), 10, DAY);
    return ok(
      await this.loginAudit.attempt(
        'otp',
        client,
        { identifier: dto.phone, device: dto.device },
        () => this.auth.verifyOtp(dto),
      ),
      'Phone verified.',
    );
  }

  /**
   * not in legacy: a single-use link that opens `next` on the web already
   * signed in (the mobile app opens it in the browser). Any role.
   */
  // security: not in legacy: 10 codes an hour per user.
  @RateLimit(10, 'user', HOUR)
  @Post('web-handoff')
  @HttpCode(200)
  async webHandoff(
    @CurrentUser() user: users,
    @CurrentTokenId() tokenId: bigint,
    @Body() body: unknown,
  ) {
    // not in legacy (2026-11-30): security: a 1-hour "Login as" session can't mint a normal 90-day session.
    if (await this.tokens.isImpersonation(tokenId))
      throw new ApiException(
        "Can't open the web app while viewing as another user.",
        403,
        'impersonation',
      );
    return ok(await this.handoff.issue(user, body));
  }

  /**
   * not in legacy: who a code would sign in, without using it, so the web can
   * ask "Continue as {name}?" before redeeming. Same errors as redeem.
   */
  @Public()
  @RateLimit(LIMITS.auth)
  @Post('web-handoff/peek')
  @HttpCode(200)
  async peekWebHandoff(@Body() body: unknown) {
    return ok(await this.handoff.peek(body));
  }

  /** not in legacy: the web redeems the code for a session token (like login, plus `next`). */
  @Public()
  @RateLimit(LIMITS.auth)
  @Post('web-handoff/redeem')
  @HttpCode(200)
  async redeemWebHandoff(@Body() body: unknown, @Client() client: ClientInfo) {
    return ok(
      await this.loginAudit.attempt('handoff', client, {}, () =>
        this.handoff.redeem(body),
      ),
      'Logged in.',
    );
  }

  /**
   * not in legacy (2026-11-29): a new access token (15 minutes) and a new refresh token
   * for a refresh token. The role in it is the user's current one; a blocked or inactive
   * account, or an ended session, gets 401 `session_expired` (sign in again).
   */
  @Public()
  @RateLimit(120) // per IP: a school's users can share one address
  @Post('refresh')
  @HttpCode(200)
  async refresh(@Body() body: unknown) {
    const plain = (body as { refresh_token?: unknown } | null)?.refresh_token;
    const sid =
      typeof plain === 'string' ? /^(\d{1,19})\./.exec(plain)?.[1] : undefined;
    // Per session as well: one token can't be hammered from many addresses.
    if (sid) await this.limiter.hit('refresh', sid, 20, MINUTE);
    const pair = await this.tokens.refresh(plain);
    if (!pair)
      throw new ApiException(
        'Your session has ended. Please sign in again.',
        401,
        'session_expired',
      );
    return ok(pair);
  }

  @Get('me')
  async me(@CurrentUser() user: users) {
    return ok(await this.auth.me(user));
  }

  @Post('logout')
  @HttpCode(200)
  async logout(
    @CurrentUser() user: users,
    @CurrentTokenId() tokenId: bigint,
    @Client() client: ClientInfo,
  ) {
    await this.tokens.revoke(tokenId);
    await this.loginAudit.signedOut('logout', user.id, client, tokenId);
    return ok(null, 'Logged out.');
  }

  /** not in legacy (2026-11-29): where the user is signed in (Settings → Sessions). */
  @Get('sessions')
  async sessions(
    @CurrentUser() user: users,
    @CurrentTokenId() tokenId: bigint,
  ) {
    const rows = await this.tokens.sessions(user.id);
    return ok(
      rows.map((r) => ({
        id: r.id,
        device: r.name,
        current: r.id === tokenId,
        last_used_at: iso8601(r.last_used_at),
        created_at: iso8601(r.created_at),
        expires_at: iso8601(r.expires_at),
      })),
    );
  }

  /** not in legacy (2026-11-29): sign one of your sessions out (404 for anyone else's). */
  @Delete('sessions/:session')
  @HttpCode(200)
  async revokeSession(
    @CurrentUser() user: users,
    @Param('session') raw: string,
    @Client() client: ClientInfo,
  ) {
    const id = routeId(raw, 'Session');
    if (!(await this.tokens.revokeOwn(user.id, id)))
      throw modelNotFound('Session', id);
    await this.loginAudit.signedOut('session_revoked', user.id, client, id);
    return ok(null, 'Session signed out.');
  }

  /** not in legacy (2026-11-29): sign out everywhere except this session. */
  @Post('logout-others')
  @HttpCode(200)
  async logoutOthers(
    @CurrentUser() user: users,
    @CurrentTokenId() tokenId: bigint,
    @Client() client: ClientInfo,
  ) {
    await this.tokens.revokeAllForUser(user.id, tokenId);
    await this.loginAudit.signedOut('logout_others', user.id, client, tokenId);
    return ok(null, 'Signed out of every other session.');
  }

  @Post('logout-all')
  @HttpCode(200)
  async logoutAll(@CurrentUser() user: users, @Client() client: ClientInfo) {
    await this.tokens.revokeAll(user.id);
    await this.loginAudit.signedOut('logout_all', user.id, client);
    return ok(null, 'All sessions cleared.');
  }
}
