const lower = (v: unknown) => (typeof v === 'string' ? v.toLowerCase() : '');

/**
 * not in legacy (2026-12-06): a changed email or phone is no longer verified. Spread the
 * result into the user update; a key that is absent or unchanged (email compared
 * case-insensitively, as the citext column does) keeps the flag.
 */
export const clearVerification = (
  before: { email: string | null; phone: string | null },
  after: { email?: unknown; phone?: unknown },
) => ({
  ...('email' in after &&
    lower(after.email) !== lower(before.email) && { email_verified_at: null }),
  ...('phone' in after &&
    (after.phone ?? null) !== before.phone && { phone_verified_at: null }),
});
