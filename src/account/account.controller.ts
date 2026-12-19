import { IMAGE_MAX_SIDE } from '../storage/image-fit';
import {
  CURRENT_PASSWORD_MAX,
  PHONE_FORMAT,
  NEW_PASSWORD_RULES,
} from '../common/http/rules';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Patch,
  Post,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { and, asc, eq, ne } from 'drizzle-orm';
import { hashPassword, verifyPassword } from '../auth/password';
import { clearVerification } from '../auth/verification-reset';
import { TokenService } from '../auth/token.service';
import { userResource } from '../auth/user.resource';
import {
  CurrentTokenId,
  CurrentUser,
} from '../common/decorators/auth.decorators';
import { Client, type ClientInfo } from '../common/decorators/client.decorator';
import { LIMITS, RateLimit } from '../common/decorators/rate-limit';
import { ApiException, ValidationFailed } from '../common/http/api.exception';
import { ok } from '../common/http/api-response';
import { parseLaravelDate } from '../common/http/laravel';
import { laravelValidate } from '../common/http/laravel-validator';
import { DB, type Db } from '../db/db';
import { personal_access_tokens, users as usersTable } from '../db/schema';
import type { users } from '../db/types';
import { NoticeMail } from '../mail/notice-mail.service';
import { StorageService } from '../storage/storage.service';
import { IMPERSONATION_DEVICE } from '../super/impersonation.controller';
import type { IncomingFile } from '../storage/upload-rules';
import {
  storeOrReject,
  uploadOptions,
  validateWithFile,
} from '../storage/uploads';

/** Profile fields shared with the teacher roster forms. */
export const PROFILE_RULES = {
  name: ['required', 'string', 'max:255'],
  phone: ['nullable', 'string', 'max:30', PHONE_FORMAT],
  dob: ['nullable', 'date', 'before:today', 'after:1900-01-01'],
  gender: ['nullable', 'in:male,female,other'],
};

/** DATE column value for a validated `dob`. */
export const dobValue = (v: unknown) =>
  typeof v === 'string'
    ? new Date(
        `${parseLaravelDate(v)!.stored.toISOString().slice(0, 10)}T00:00:00Z`,
      )
    : null;

/** users.phone is unique in the DB; legacy surfaced a duplicate as a 500. */
export async function assertPhoneFree(
  db: Db,
  phone: unknown,
  ignoreId?: bigint,
) {
  if (typeof phone !== 'string') return;
  const taken = await db.query.users.findFirst({
    where: and(
      eq(usersTable.phone, phone),
      ignoreId ? ne(usersTable.id, ignoreId) : undefined,
    ),
    columns: { id: true },
    orderBy: [asc(usersTable.id)],
  });
  if (taken)
    throw new ValidationFailed({
      phone: ['The phone has already been taken.'],
    });
}

/**
 * New (not in the legacy API): account settings for every role, ported from the
 * legacy web AccountController / StudentController profileUpdate + passwordUpdate.
 */
@Controller('me')
export class AccountController {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly storage: StorageService,
    private readonly tokens: TokenService,
    private readonly notices: NoticeMail,
  ) {}

  /** Multipart: name, phone, dob, gender, and an optional `avatar` image (≤4 MB). */
  /**
   * Legacy LocaleController (web): save the chosen language on the user
   * (forceFill(['locale'])->save(), so an unchanged choice writes nothing).
   */
  @Post('locale')
  @HttpCode(200)
  async locale(@CurrentUser() user: users, @Body() body: unknown) {
    const { locale } = (await laravelValidate(this.db, body, {
      locale: ['required', 'in:en,hi,te'],
    })) as { locale: string };
    if (user.locale !== locale) {
      await this.db
        .update(usersTable)
        .set({ locale, updated_at: new Date() })
        .where(eq(usersTable.id, user.id));
    }
    return ok({ locale }, 'Language updated.');
  }

  /**
   * not in legacy (2026-11-29): the web app's display choices (theme, card style), kept on
   * the account so they follow the user across browsers. `{}` when never chosen (the web
   * app then shows Classic). Not part of the user payloads (hidden), so those keep legacy's keys.
   */
  @Get('preferences')
  preferences(@CurrentUser() user: users) {
    return ok(user.preferences ?? {});
  }

  @Patch('preferences')
  @RateLimit(30, 'user')
  async savePreferences(
    @CurrentUser() user: users,
    @CurrentTokenId() tokenId: bigint,
    @Body() body: unknown,
  ) {
    const data = (await laravelValidate(this.db, body, {
      theme: ['required_without:cards', 'string', 'in:classic,light,dark'],
      cards: ['required_without:theme', 'string', 'in:plain,colorful'],
    })) as { theme?: string; cards?: string };
    // Someone viewing as this user (login-as) may look around, but not change their settings.
    const token = await this.db.query.personal_access_tokens.findFirst({
      where: eq(personal_access_tokens.id, tokenId),
      columns: { name: true },
    });
    if (token?.name === IMPERSONATION_DEVICE)
      throw new ApiException(
        "Display settings can't be changed while viewing as another user.",
        403,
      );
    const current = user.preferences ?? {};
    const next = { ...current, ...data };
    if (JSON.stringify(next) !== JSON.stringify(current)) {
      await this.db
        .update(usersTable)
        .set({ preferences: next, updated_at: new Date() })
        .where(eq(usersTable.id, user.id));
    }
    return ok(next, 'Saved.');
  }

  @Post('profile')
  @HttpCode(200)
  @RateLimit(10, 'user') // security: not in legacy: counted before the upload is buffered
  @UseInterceptors(FileInterceptor('avatar', uploadOptions(12)))
  async profile(
    @CurrentUser() user: users,
    @Body() body: unknown,
    @UploadedFile() avatar?: IncomingFile,
  ) {
    const data = await validateWithFile(this.db, body, PROFILE_RULES, avatar, {
      field: 'avatar',
      kind: 'image',
      maxKb: 4096,
    });
    await assertPhoneFree(this.db, data.phone, user.id);
    const url = avatar
      ? await storeOrReject('avatar', () =>
          // security: not in legacy: private, served by signed link
          this.storage.storeCloud(avatar, 'image', {
            private: true,
            maxSide: IMAGE_MAX_SIDE.avatar,
          }),
        )
      : undefined;

    await this.db
      .update(usersTable)
      .set({
        // `$user->update($validated)`: only the fields that were sent.
        ...('name' in data && { name: data.name as string }),
        ...('phone' in data && { phone: data.phone as string | null }),
        ...('dob' in data && { dob: dobValue(data.dob) }),
        ...('gender' in data && { gender: data.gender as string | null }),
        ...(url && { avatar: url }),
        ...clearVerification(user, data), // not in legacy (2026-12-06)
        updated_at: new Date(),
      })
      .where(eq(usersTable.id, user.id));
    const updated = await this.db.query.users.findFirst({
      where: eq(usersTable.id, user.id),
      with: { schools: true },
    });
    if (!updated) throw new Error(`No users record for id ${user.id}`);
    if (url) await this.storage.delete(user.avatar);
    return ok(userResource(updated), 'Profile updated successfully.');
  }

  // security: not in legacy: rate-limited like login (per user), since it checks the current password.
  @RateLimit(LIMITS.auth, 'user')
  @Post('password')
  @HttpCode(200)
  async password(
    @CurrentUser() user: users,
    @CurrentTokenId() tokenId: bigint,
    @Client() client: ClientInfo,
    @Body() body: unknown,
  ) {
    // Laravel: current_password => required|current_password,
    //          password => required|confirmed|min:8|different:current_password
    let errors: Record<string, string[]> = {};
    let data: Record<string, unknown> = {};
    try {
      data = await laravelValidate(this.db, body, {
        current_password: ['required', 'string', `max:${CURRENT_PASSWORD_MAX}`],
        password: [
          'required',
          'string',
          'confirmed',
          ...NEW_PASSWORD_RULES,
          'different:current_password',
        ],
      });
    } catch (e) {
      if (!(e instanceof ValidationFailed)) throw e;
      errors = (e.getResponse() as { errors: Record<string, string[]> }).errors;
    }
    const current = (body as Record<string, unknown> | null)?.current_password;
    if (
      !errors.current_password &&
      !(await verifyPassword(
        typeof current === 'string' ? current : '',
        user.password,
      ))
    ) {
      errors = { current_password: ['The password is incorrect.'], ...errors };
    }
    if (Object.keys(errors).length) throw new ValidationFailed(errors);

    await this.db
      .update(usersTable)
      .set({
        password: await hashPassword(data.password as string),
        must_change_password: false, // not in legacy (2026-12-05)
        updated_at: new Date(),
      })
      .where(eq(usersTable.id, user.id));
    // security: not in legacy: every other session is signed out; this one stays.
    await this.tokens.revokeAllForUser(user.id, tokenId);
    void this.notices.passwordChanged(user, client); // not in legacy (2026-12-06)
    return ok(null, 'Password changed successfully.');
  }
}
