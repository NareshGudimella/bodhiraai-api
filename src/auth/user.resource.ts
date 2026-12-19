import type { branches, schools, users } from '../db/types';
import { roleLabel } from '../common/roles';
import { schoolBranding } from '../common/branding';
import { signedFileUrl } from '../storage/file-url';

/** Mirrors App\Http\Resources\UserResource. */
export function userResource(
  user: users & { schools?: schools | null; branches?: branches | null },
) {
  return {
    id: Number(user.id),
    public_id: user.public_id, // not in legacy: the id for URLs
    name: user.name,
    email: user.email,
    phone: user.phone,
    role: user.role,
    role_label: roleLabel(user.role),
    avatar: signedFileUrl(user.avatar), // security: not in legacy: signed private-file link
    grade: user.grade,
    gender: user.gender,
    dob: user.dob ? user.dob.toISOString().slice(0, 10) : null,
    status: user.status,
    // not in legacy (2026-12-05): a student an admin added who hasn't finished onboarding.
    onboarding_required: user.role === 'student' && user.onboarded_at === null,
    // not in legacy (2026-12-06): the stepped self sign-up's next step; null = finished.
    signup_step: user.signup_step ?? null,
    // not in legacy (2026-12-05): staff set a temporary password; the clients show the change-password screen until it is changed.
    must_change_password: user.must_change_password,
    // not in legacy: the branch (null = the whole institution; a branch_manager always has one).
    branch_id: user.branch_id === null ? null : Number(user.branch_id),
    ...(user.branches !== undefined && {
      branch: user.branches
        ? {
            id: Number(user.branches.id),
            public_id: user.branches.public_id,
            name: user.branches.name,
            code: user.branches.code,
          }
        : null,
    }),
    // Additive (not in legacy's UserResource): the web app's language.
    locale: user.locale,
    ...(user.schools !== undefined && {
      // not in legacy: Bodhira Direct members show no school, so released apps
      // keep treating them as individual students (common/direct-school.ts).
      school:
        user.schools && !user.schools.is_direct
          ? {
              id: Number(user.schools.id),
              slug: user.schools.slug, // not in legacy
              name: user.schools.name,
              code: user.schools.code,
              max_branches: user.schools.max_branches, // not in legacy: multi-branch when > 1
              payment_due: user.schools.payment_due, // not in legacy (2026-12-19): only Billing opens until it pays
              logo: signedFileUrl(user.schools.logo), // security: not in legacy: signed private-file link
              // not in legacy (2026-12-05): white-label name, logo and theme, for everyone in the institute.
              branding: schoolBranding(user.schools),
            }
          : null,
    }),
    email_verified: Boolean(user.email_verified_at),
    phone_verified: Boolean(user.phone_verified_at),
    created_at: user.created_at
      ? user.created_at.toISOString().replace(/\.\d{3}Z$/, '+00:00')
      : null,
  };
}

export type UserResource = ReturnType<typeof userResource>;
