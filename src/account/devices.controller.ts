import {
  Body,
  Controller,
  Delete,
  HttpCode,
  Inject,
  Post,
} from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { TokenService } from '../auth/token.service';
import {
  CurrentTokenId,
  CurrentUser,
} from '../common/decorators/auth.decorators';
import { RateLimit } from '../common/decorators/rate-limit';
import { ApiException } from '../common/http/api.exception';
import { ok } from '../common/http/api-response';
import { laravelValidate } from '../common/http/laravel-validator';
import { DB, type Db } from '../db/db';
import { device_tokens } from '../db/schema';
import type { users } from '../db/types';

/**
 * not in legacy (2026-12-06): FCM registration tokens of the mobile apps, so the API can push
 * notifications. A token belongs to the session that registered it: signing that session
 * out deletes it (FK cascade).
 */
@Controller('me/devices')
export class DevicesController {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly tokens: TokenService,
  ) {}

  @Post()
  @HttpCode(200)
  @RateLimit(30, 'user')
  async register(
    @CurrentUser() user: users,
    @CurrentTokenId() tokenId: bigint,
    @Body() body: unknown,
  ) {
    const data = await laravelValidate(this.db, body, {
      token: ['required', 'string', 'max:4096'],
      platform: ['required', 'in:android,ios'],
      app_version: ['nullable', 'string', 'max:20'],
    });
    // A "Login as" session must not take the user's notifications to the admin's phone.
    if (await this.tokens.isImpersonation(tokenId))
      throw new ApiException(
        "Notifications can't be registered while viewing as another user.",
        403,
      );
    const now = new Date();
    const values = {
      user_id: user.id,
      token: data.token as string,
      platform: data.platform as string,
      personal_access_token_id: tokenId,
      app_version: (data.app_version as string | null) ?? null,
      last_seen_at: now,
      updated_at: now,
    };
    const [row] = await this.db
      .insert(device_tokens)
      .values({ ...values, created_at: now })
      .onConflictDoUpdate({ target: device_tokens.token, set: values })
      .returning({ id: device_tokens.id });
    return ok({ id: row.id }, 'Device registered.');
  }

  @Delete()
  @HttpCode(200)
  @RateLimit(30, 'user')
  async remove(@CurrentUser() user: users, @Body() body: unknown) {
    const data = await laravelValidate(this.db, body, {
      token: ['required', 'string', 'max:4096'],
    });
    await this.db
      .delete(device_tokens)
      .where(
        and(
          eq(device_tokens.user_id, user.id),
          eq(device_tokens.token, data.token as string),
        ),
      );
    return ok(null, 'Device removed.');
  }
}
