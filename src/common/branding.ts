import { jsonCast } from './http/laravel';
import {
  DEFAULT_THEME,
  onBrand,
  themeFromColours,
  type Theme,
} from '../super/color-extractor';
import { signedFileUrl } from '../storage/file-url';

/** not in legacy (2026-12-05): `schools.settings.branding`, the white-label settings an institution admin controls. */
export interface BrandingSettings {
  enabled: boolean;
  name: string | null;
  colours: 'logo' | 'custom';
  primary?: string;
  brand?: string;
}

type SchoolLike = {
  name: string;
  logo: string | null;
  settings: string | null;
  is_direct?: boolean;
};

export const brandingSettings = (s: { settings: string | null }) => {
  const b = jsonCast<Record<string, unknown>>(s.settings)?.branding as
    Partial<BrandingSettings> | undefined;
  return {
    enabled: b?.enabled === true,
    name: b?.name || null,
    colours: b?.colours === 'custom' ? 'custom' : 'logo',
    primary: b?.primary,
    brand: b?.brand,
  } as BrandingSettings;
};

/** The effective 7-colour theme plus `on_brand`. */
export function effectiveTheme(s: { settings: string | null }) {
  const b = brandingSettings(s);
  const theme: Theme =
    b.colours === 'custom' && b.primary && b.brand
      ? themeFromColours(b.primary, b.brand)
      : (jsonCast<{ theme?: Theme }>(s.settings)?.theme ?? DEFAULT_THEME);
  return { ...theme, on_brand: onBrand(theme.brand) };
}

/** What the institute's members (and the invite page) get: null unless the school turned branding on. */
export function schoolBranding(
  s: (SchoolLike & { slug: string }) | null | undefined,
) {
  if (!s || s.is_direct) return null;
  const b = brandingSettings(s);
  if (!b.enabled) return null;
  return {
    name: b.name ?? s.name,
    // Legacy-app files (/media/…, /cloud/…) are not carried over: no logo (2026-11-30).
    logo:
      s.logo && !/^\/(media|cloud)\//.test(s.logo)
        ? signedFileUrl(s.logo) || null
        : null,
    theme: effectiveTheme(s),
    // The institute's own sign-in page, to share and to show in invites.
    login_url: `${(process.env.WEB_URL ?? 'http://localhost:3000').replace(/\/$/, '')}/login/${s.slug}`,
  };
}
