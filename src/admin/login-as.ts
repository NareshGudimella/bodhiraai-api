import { eq } from 'drizzle-orm';
import { jsonCast, phpJsonEncode } from '../common/http/laravel';
import type { Db } from '../db/db';
import { schools } from '../db/schema';

/**
 * not in legacy (2026-11-29): whether this institution's admins may "Login as" their
 * branch managers. Off unless a super admin turns it on (`schools.settings.admin_login_as`).
 */
export const adminLoginAsEnabled = (school: { settings: string | null }) =>
  jsonCast<Record<string, unknown>>(school.settings)?.admin_login_as === true;

/** Turns it on or off, keeping the other settings (the theme). */
export async function setAdminLoginAs(
  db: Db,
  school: { id: bigint; settings: string | null },
  enabled: boolean,
) {
  const settings = jsonCast<Record<string, unknown>>(school.settings) ?? {};
  settings.admin_login_as = enabled;
  await db
    .update(schools)
    .set({ settings: phpJsonEncode(settings), updated_at: new Date() })
    .where(eq(schools.id, school.id));
}
