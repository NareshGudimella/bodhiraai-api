import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Post,
  Put,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { and, eq, isNull } from 'drizzle-orm';
import { AuditService } from '../cms/audit.service';
import {
  CurrentUser,
  Public,
  Roles,
} from '../common/decorators/auth.decorators';
import { Client, type ClientInfo } from '../common/decorators/client.decorator';
import { RateLimit } from '../common/decorators/rate-limit';
import { ok } from '../common/http/api-response';
import { ValidationFailed } from '../common/http/api.exception';
import { forbidden, jsonCast, phpJsonEncode } from '../common/http/laravel';
import { laravelValidate } from '../common/http/laravel-validator';
import {
  brandingSettings,
  effectiveTheme,
  type BrandingSettings,
} from '../common/branding';
import { Role } from '../common/roles';
import { DB, type Db } from '../db/db';
import { schools } from '../db/schema';
import type { schools as School, users } from '../db/types';
import { IMAGE_MAX_SIDE } from '../storage/image-fit';
import { fileKeyOf, signedFileUrl, signFileKey } from '../storage/file-url';
import { StorageService } from '../storage/storage.service';
import { themeFromImage } from '../super/color-extractor';
import {
  storeOrReject,
  uploadOptions,
  validateWithFile,
} from '../storage/uploads';
import type { IncomingFile } from '../storage/upload-rules';

const HEX = '/^#[0-9a-f]{6}$/i';
const RULES = {
  enabled: ['required', 'boolean'],
  name: ['nullable', 'string', 'max:60'],
  colours: ['required', 'in:logo,custom'],
  primary: ['required_if:colours,custom', 'nullable', 'string', `regex:${HEX}`],
  brand: ['required_if:colours,custom', 'nullable', 'string', `regex:${HEX}`],
};
const LOGO_RULE = {
  field: 'logo',
  kind: 'image' as const,
  maxKb: 5120,
  mimes: ['png', 'jpg', 'jpeg', 'webp'],
};

/**
 * not in legacy (2026-12-05): white-label branding for the institution's students
 * (name, logo, colours), set by the institution admin (not branch managers).
 * Stored in `schools.settings.branding`; the logo is the school logo.
 */
@Controller('admin/branding')
@Roles(Role.Admin)
export class BrandingController {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly audit: AuditService,
    private readonly storage: StorageService,
  ) {}

  private async school(admin: users) {
    const s = admin.school_id
      ? await this.db.query.schools.findFirst({
          where: and(
            eq(schools.id, admin.school_id),
            isNull(schools.deleted_at),
          ),
        })
      : null;
    if (!s) throw forbidden();
    return s;
  }

  private view(s: School) {
    const b = brandingSettings(s);
    return {
      enabled: b.enabled,
      name: b.name ?? s.name,
      logo:
        s.logo && !/^\/(media|cloud)\//.test(s.logo)
          ? signedFileUrl(s.logo) || null
          : null,
      colours: b.colours,
      primary: b.primary ?? null,
      brand: b.brand ?? null,
      theme: effectiveTheme(s),
    };
  }

  private save(s: School, patch: Record<string, unknown>) {
    return this.db
      .update(schools)
      .set({ ...patch, updated_at: new Date() })
      .where(eq(schools.id, s.id))
      .returning()
      .then((r) => r[0]);
  }

  @Get()
  async show(@CurrentUser() admin: users) {
    return ok(this.view(await this.school(admin)));
  }

  @Put()
  async update(
    @CurrentUser() admin: users,
    @Body() body: unknown,
    @Client() client: ClientInfo,
  ) {
    const s = await this.school(admin);
    const d = await laravelValidate(this.db, body, RULES);
    const custom = d.colours === 'custom';
    const branding: BrandingSettings = {
      enabled: d.enabled === true || d.enabled === 1 || d.enabled === '1',
      name: ((d.name as string | null) ?? '').trim() || null,
      colours: custom ? 'custom' : 'logo',
      ...(custom && {
        primary: (d.primary as string).toUpperCase(),
        brand: (d.brand as string).toUpperCase(),
      }),
    };
    const settings = jsonCast<Record<string, unknown>>(s.settings) ?? {};
    settings.branding = branding;
    const row = await this.save(s, { settings: phpJsonEncode(settings) });
    await this.audit.log(
      admin,
      client,
      'school.branding_updated',
      { type: 'App\\Models\\School', id: s.id },
      { ...branding },
    );
    return ok(this.view(row), 'Branding saved.');
  }

  @Post('logo')
  @HttpCode(200)
  @RateLimit(10, 'user')
  @UseInterceptors(FileInterceptor('logo', uploadOptions(6)))
  async setLogo(
    @CurrentUser() admin: users,
    @Body() body: unknown,
    @Client() client: ClientInfo,
    @UploadedFile() logo?: IncomingFile,
  ) {
    const s = await this.school(admin);
    await validateWithFile(this.db, body, {}, logo, LOGO_RULE);
    if (!logo)
      throw ValidationFailed.field('logo', 'The logo field is required.');
    // Same as SuperService.attachLogo: private file, theme derived from its colours.
    const url = await storeOrReject('logo', () =>
      this.storage.store(logo, 'image', `schools/${s.id}/logo`, {
        private: true,
        maxSide: IMAGE_MAX_SIDE.logo,
      }),
    );
    await this.storage.delete(s.logo);
    const settings = jsonCast<Record<string, unknown>>(s.settings) ?? {};
    settings.theme = await themeFromImage(logo.buffer);
    const row = await this.save(s, {
      logo: url,
      settings: phpJsonEncode(settings),
    });
    await this.audit.log(
      admin,
      client,
      'school.logo_updated',
      { type: 'App\\Models\\School', id: s.id },
      null,
    );
    return ok(this.view(row), 'Logo saved.');
  }

  @Delete('logo')
  async removeLogo(@CurrentUser() admin: users, @Client() client: ClientInfo) {
    const s = await this.school(admin);
    const settings = jsonCast<Record<string, unknown>>(s.settings) ?? {};
    delete settings.theme; // the "from the logo" colours go with the logo
    const row = await this.save(s, {
      logo: null,
      settings: phpJsonEncode(settings),
    });
    await this.storage.delete(s.logo);
    await this.audit.log(
      admin,
      client,
      'school.logo_removed',
      { type: 'App\\Models\\School', id: s.id },
      null,
    );
    return ok(this.view(row), 'Logo removed.');
  }
}

/** not in legacy (2026-12-05): what the school's own sign-in page (/login/<slug>) shows. */
@Controller('schools')
export class SchoolLoginBrandingController {
  constructor(@Inject(DB) private readonly db: Db) {}

  @Public()
  @RateLimit(60)
  @Get(':slug/login-branding')
  async show(@Param('slug') slug: string) {
    const s = await this.db.query.schools.findFirst({
      where: and(eq(schools.slug, slug), isNull(schools.deleted_at)),
    });
    if (!s || s.is_direct || !brandingSettings(s).enabled)
      throw new NotFoundException('Not found.');
    const key = fileKeyOf(s.logo);
    return ok({
      slug: s.slug,
      name: brandingSettings(s).name ?? s.name,
      // 23 h (the server's longest accepted link is 24 h): the page is anonymous.
      // Legacy-app files (/media/…, /cloud/…) are not carried over: no logo.
      logo: key
        ? signFileKey(key, { ttl: 82_800 })
        : s.logo && !/^\/(media|cloud)\//.test(s.logo)
          ? s.logo
          : null,
      theme: effectiveTheme(s),
    });
  }
}
