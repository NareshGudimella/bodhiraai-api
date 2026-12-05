/** not in legacy (2026-12-05): the ?ref= code of an app/site link. An invalid one is ignored, never an error. */
export const REFERRAL_CODE = /^[A-Za-z0-9_-]{3,32}$/;

/** Upper-cased, so ASHA25 and asha25 count as one code. */
export const referralCode = (v: unknown): string | null =>
  typeof v === 'string' && REFERRAL_CODE.test(v) ? v.toUpperCase() : null;
