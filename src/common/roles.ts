/** Mirrors App\Enums\Role in the legacy Laravel app, plus the 2026-11-28 roles (not in legacy, docs/roles-contract.md). */
export enum Role {
  Student = 'student',
  Teacher = 'teacher',
  Parent = 'parent',
  Admin = 'admin',
  SuperAdmin = 'super_admin',
  ContentManager = 'content_manager',
  // not in legacy (2026-11-29): the website (Web Studio) only; Content Manager is courses only since then.
  CmsManager = 'cms_manager',
  // not in legacy: platform staff (school_id NULL), created by the Super Admin.
  Sales = 'sales',
  Accounts = 'accounts',
  Seo = 'seo',
  // not in legacy: runs one branch of an institution (users.branch_id required).
  BranchManager = 'branch_manager',
}

const LABELS: Record<Role, string> = {
  [Role.Student]: 'Student',
  [Role.Teacher]: 'Teacher',
  [Role.Parent]: 'Parent',
  [Role.Admin]: 'Institution Admin', // legacy: "School Admin"
  [Role.SuperAdmin]: 'Super Admin',
  [Role.ContentManager]: 'Content Manager',
  [Role.CmsManager]: 'CMS Manager',
  [Role.Sales]: 'Sales',
  [Role.Accounts]: 'Accounts',
  [Role.Seo]: 'SEO',
  [Role.BranchManager]: 'Branch Manager',
};

export function roleLabel(role: string): string | null {
  return LABELS[role as Role] ?? null;
}

/** Staff accounts the Super Admin creates at /super/staff. */
export const STAFF_ROLES = [
  Role.ContentManager,
  Role.CmsManager,
  Role.Sales,
  Role.Accounts,
  Role.Seo,
] as const;

/**
 * Role groups for `@Roles(...)` (permission matrix, docs/roles-contract.md).
 * A controller or method lists the group that may call it.
 */
export const RoleGroups = {
  /** Course content library: subjects, chapters, lessons, quizzes, syllabi and boards. */
  content: [Role.SuperAdmin, Role.ContentManager],
  /** The Web Studio's own pages (dashboard, menus, the rest of the website) (2026-11-29: the CMS Manager, not the Content Manager). */
  website: [Role.SuperAdmin, Role.CmsManager],
  /** Website content: pages, posts, categories, collections, media, site images (the seo role too). */
  cmsContent: [Role.SuperAdmin, Role.CmsManager, Role.Seo],
  /** Institutions: sales sees its own only (SuperService.findSchool), accounts all. */
  institutions: [Role.SuperAdmin, Role.Sales, Role.Accounts],
  /** Plan, expiry, caps, grants, billing, revenue, the plan catalogue. */
  billing: [Role.SuperAdmin, Role.Accounts],
  /** Demo requests, contacts, newsletter, enquiries: read. */
  leadsRead: [Role.SuperAdmin, Role.Sales, Role.Accounts],
  /** Leads: change and delete (accounts is read only). */
  leadsWrite: [Role.SuperAdmin, Role.Sales],
  /** Site settings: each role sees its own groups (cms-site.controller). */
  settings: [Role.SuperAdmin, Role.CmsManager, Role.Accounts, Role.Seo],
  /** Bodhira Direct (individual) students: add them, link their parents. */
  direct: [Role.SuperAdmin, Role.Sales, Role.Accounts],
  /** not in legacy (2026-12-05): the app-link referral report. */
  referrals: [Role.SuperAdmin, Role.Sales],
  /** /admin/*: the institution's admin and a branch manager (scoped to the branch). */
  institutionStaff: [Role.Admin, Role.BranchManager],
};

/** Roles whose users have no school (platform side). */
export const isPlatformRole = (role: string) =>
  role === (Role.SuperAdmin as string) ||
  (STAFF_ROLES as readonly string[]).includes(role);

/** Sanctum token abilities issued at login (AuthController::abilitiesFor). */
export function abilitiesFor(role: string): string[] {
  return role === (Role.SuperAdmin as string)
    ? [`role:${role}`, '*']
    : [`role:${role}`];
}
