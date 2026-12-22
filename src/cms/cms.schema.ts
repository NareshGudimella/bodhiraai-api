/**
 * Declarative schemas from the legacy CMS controllers: global settings
 * (SettingsController::schema), page section types (PageController) and the
 * simple content collections (CmsResourceController subclasses).
 */

/**
 * security: not in legacy: the limits a settings value gets on save (legacy
 * validated nothing). Per type, with overrides by `group.key`.
 */
export const SETTING_RULES = {
  text: ['nullable', 'string', 'max:255'],
  textarea: ['nullable', 'string', 'max:2000'],
  code: ['nullable', 'string', 'max:5000'],
  color: ['nullable', 'string', 'max:30'],
  image: ['nullable', 'string', 'max:500'],
  number: ['nullable', 'integer', 'min:0', 'max:1000'],
  boolean: ['nullable', 'in:1,0,true,false,on,off,yes,no'],
} as const;
export const SETTING_OVERRIDES: Record<string, string[]> = {
  'contact.email': ['nullable', 'email', 'max:190'],
  'grievance.email': ['nullable', 'email', 'max:190'],
  'billing.email': ['nullable', 'email', 'max:190'],
  'emails.team_address': ['nullable', 'email', 'max:190'], // not in legacy (2026-12-06)
  // not in legacy (2026-12-05): GST rates in whole percent (India's slabs top out at 40 %).
  'billing.gst_individual_pct': ['nullable', 'integer', 'min:0', 'max:40'],
  'billing.gst_school_pct': ['nullable', 'integer', 'min:0', 'max:40'],
  'contact.phone': ['nullable', 'string', 'max:40'],
  'contact.whatsapp': ['nullable', 'string', 'max:40'],
  'grievance.phone': ['nullable', 'string', 'max:40'],
  // not in legacy (2026-12-05): store listings for /get-app, https only.
  'app.android_url': ['nullable', 'url', 'regex:#^https://#i', 'max:255'],
  'app.ios_url': ['nullable', 'url', 'regex:#^https://#i', 'max:255'],
  // not in legacy (2026-12-05): the D&B D-U-N-S® Registered profile link (seal and QR open it).
  'dnb.profile_url': ['nullable', 'url', 'regex:#^https://#i', 'max:500'],
  'home.video_url': ['nullable', 'string', 'max:500'],
  'theme.radius': ['nullable', 'integer', 'min:0', 'max:64'],
  'theme.mode': ['nullable', 'string', 'max:20'],
};

export type SettingField = {
  key: string;
  label: string;
  type: 'text' | 'textarea' | 'image' | 'color' | 'code' | 'number' | 'boolean';
  /** not in legacy (2026-12-06): shown as the value until the group is saved (matches the code's fallback). */
  default?: boolean;
};

export const SETTINGS_SCHEMA: Record<
  string,
  { label: string; icon: string; fields: SettingField[] }
> = {
  general: {
    label: 'General',
    icon: 'fa-globe',
    fields: [
      { key: 'site_name', label: 'Site name', type: 'text' },
      { key: 'tagline', label: 'Tagline', type: 'text' },
      // not in legacy (2026-12-06): uploads here replace the site's logos and favicon (see SiteController.chrome).
      {
        key: 'logo_light',
        label: 'Logo for light backgrounds',
        type: 'image',
      },
      {
        key: 'logo_dark',
        label: 'Logo for dark backgrounds (header, footer, sign-in)',
        type: 'image',
      },
      { key: 'favicon', label: 'Favicon (square)', type: 'image' },
      { key: 'default_og', label: 'Default OG image', type: 'image' },
    ],
  },
  // Removed 2026-12-06 (legacy never applied them either): Brand colours and fonts. The site's look is fixed in its stylesheet.
  contact: {
    label: 'Contact',
    icon: 'fa-address-book',
    fields: [
      { key: 'email', label: 'Email', type: 'text' },
      { key: 'phone', label: 'Phone', type: 'text' },
      { key: 'whatsapp', label: 'WhatsApp', type: 'text' },
      { key: 'address', label: 'Address', type: 'textarea' },
      // Not in legacy: the website header, footer and contact page read it.
      { key: 'hours', label: 'Opening hours', type: 'text' },
      { key: 'map_embed', label: 'Google Maps embed', type: 'code' },
    ],
  },
  // Not in legacy: business and DPDP details shown on the legal pages, footer and contact page.
  company: {
    label: 'Company',
    icon: 'fa-building',
    fields: [
      { key: 'legal_name', label: 'Registered company name', type: 'text' },
      { key: 'address', label: 'Registered office address', type: 'textarea' },
      { key: 'cin', label: 'CIN', type: 'text' },
      { key: 'gstin', label: 'GSTIN', type: 'text' },
    ],
  },
  grievance: {
    label: 'Grievance Officer',
    icon: 'fa-user-shield',
    fields: [
      { key: 'name', label: 'Name', type: 'text' },
      { key: 'email', label: 'Email', type: 'text' },
      { key: 'phone', label: 'Phone', type: 'text' },
    ],
  },
  billing: {
    label: 'Billing',
    icon: 'fa-receipt',
    fields: [
      { key: 'email', label: 'Refunds & billing email', type: 'text' },
      // not in legacy (2026-12-05): empty = the default (18 % students, 0 % schools).
      // text, not number: a blank number saves as 0 (legacy cast), a blank text keeps the default.
      {
        key: 'gst_individual_pct',
        label: 'GST on student plans (%) — blank = 18',
        type: 'text',
      },
      {
        key: 'gst_school_pct',
        label: 'GST on school plans (%) — blank = 0',
        type: 'text',
      },
    ],
  },
  seo: {
    label: 'SEO & Analytics',
    icon: 'fa-magnifying-glass-chart',
    fields: [
      { key: 'title_suffix', label: 'Meta title suffix', type: 'text' },
      {
        key: 'meta_description',
        label: 'Default meta description',
        type: 'textarea',
      },
      { key: 'robots', label: 'Robots directive', type: 'text' },
      { key: 'ga_id', label: 'Google Analytics ID', type: 'text' },
      { key: 'gtm_id', label: 'Google Tag Manager ID', type: 'text' },
      { key: 'fb_pixel', label: 'Facebook Pixel ID', type: 'text' },
      { key: 'sitemap_enabled', label: 'Enable sitemap.xml', type: 'boolean' },
    ],
  },
  // Not in legacy: the homepage video (a public MP4 or a YouTube link; none = no play button).
  home: {
    label: 'Home page',
    icon: 'fa-circle-play',
    fields: [
      { key: 'video_url', label: 'Homepage video URL', type: 'text' },
      // not in legacy (2026-12-22): the redesigned homepage at /; off = the original one.
      {
        key: 'new_design',
        label:
          'Use the new homepage design (turn off to go back to the original)',
        type: 'boolean',
        default: false,
      },
    ],
  },
  // not in legacy (2026-12-06): the transactional emails legacy never sent; all on until saved here.
  emails: {
    label: 'Emails',
    icon: 'fa-envelope',
    fields: [
      {
        key: 'welcome',
        label: 'Welcome email after sign-up',
        type: 'boolean',
        default: true,
      },
      {
        key: 'password_changed',
        label: 'Email when a password is changed',
        type: 'boolean',
        default: true,
      },
      {
        key: 'account_created',
        label: 'Email sign-in details when an administrator creates an account',
        type: 'boolean',
        default: true,
      },
      {
        key: 'school_created',
        label: 'Email an institution when it is created',
        type: 'boolean',
        default: true,
      },
      {
        key: 'branch_created',
        label: 'Email the institution and its admins when a branch is created',
        type: 'boolean',
        default: true,
      },
      {
        key: 'lead_notify',
        label: 'Email the team about new contact, enquiry and demo requests',
        type: 'boolean',
        default: true,
      },
      {
        key: 'lead_confirm',
        label: 'Confirmation email to people who contact us',
        type: 'boolean',
        default: true,
      },
      {
        key: 'newsletter_welcome',
        label: 'Welcome email to new newsletter subscribers',
        type: 'boolean',
        default: true,
      },
      {
        key: 'plan_reminders',
        label: 'Plan expiry reminders (7 days, 1 day, and when it ends)',
        type: 'boolean',
        default: true,
      },
      {
        key: 'payment_failed',
        label: 'Email when a payment fails',
        type: 'boolean',
        default: true,
      },
      {
        key: 'plan_activated',
        label: 'Email when a plan is activated without payment',
        type: 'boolean',
        default: true,
      },
      {
        key: 'team_address',
        label: 'Team address for new-lead emails (blank = Contact email)',
        type: 'text',
      },
    ],
  },
  // Not in legacy (2026-12-05): store listings the public /get-app link redirects to.
  app: {
    label: 'Mobile app',
    icon: 'fa-mobile-alt',
    fields: [
      { key: 'android_url', label: 'Google Play listing URL', type: 'text' },
      { key: 'ios_url', label: 'App Store listing URL', type: 'text' },
    ],
  },
  // not in legacy (2026-12-05): Dun & Bradstreet D-U-N-S® Registered seal in the site footer.
  dnb: {
    label: 'D&B D-U-N-S® seal',
    icon: 'fa-certificate',
    fields: [
      {
        key: 'enabled',
        label: 'Show the seal in the website footer',
        type: 'boolean',
        default: true,
      },
      // not in legacy (2026-12-22, owner): D&B's own live seal, floating in the corner of every page.
      {
        key: 'floating_seal',
        label: "Show D&B's live seal floating in the bottom-right corner",
        type: 'boolean',
        default: true,
      },
      {
        key: 'profile_url',
        label: 'D-U-N-S® profile link (from D&B)',
        type: 'text',
      },
      {
        key: 'seal_image',
        label: 'Seal image (Image for Signature; empty uses the built-in one)',
        type: 'image',
      },
      {
        key: 'qr_image',
        label: 'QR code (for marketing collaterals)',
        type: 'image',
      },
    ],
  },
  footer: {
    label: 'Footer',
    icon: 'fa-shoe-prints',
    fields: [
      { key: 'about', label: 'About blurb', type: 'textarea' },
      { key: 'copyright', label: 'Copyright line', type: 'text' },
    ],
  },
  theme: {
    label: 'Theme',
    icon: 'fa-paintbrush',
    fields: [
      { key: 'mode', label: 'Default mode (light/dark)', type: 'text' },
      { key: 'radius', label: 'Corner radius (px)', type: 'number' },
    ],
  },
};

/** PageController::SECTION_TYPES. */
export const SECTION_TYPES: Record<string, string> = {
  hero: 'Hero',
  about: 'About',
  stats: 'Stats / Counters',
  services: 'Services grid',
  features: 'Features grid',
  promo: 'Promo banner',
  testimonials: 'Testimonials',
  faq: 'FAQ',
  team: 'Team',
  logos: 'Logo cloud',
  cta: 'Call to action',
  contact_form: 'Contact form',
  rich_text: 'Rich text',
};

export type ResourceField = {
  name: string;
  label: string;
  type:
    'text' | 'textarea' | 'richtext' | 'number' | 'boolean' | 'image' | 'color';
  rules: string[];
  col?: boolean;
  help?: string;
};

const SORT: ResourceField = {
  name: 'sort_order',
  label: 'Sort order',
  type: 'number',
  rules: ['nullable', 'integer', 'min:0', 'max:9999'],
  col: true,
};
const VISIBLE: ResourceField = {
  name: 'is_active',
  label: 'Visible',
  type: 'boolean',
  rules: ['nullable', 'boolean'],
  col: true,
};
const FEATURED: ResourceField = {
  name: 'is_featured',
  label: 'Featured',
  type: 'boolean',
  rules: ['nullable', 'boolean'],
  col: true,
};

export type ResourceDef = {
  /** Table name. */
  table:
    | 'services'
    | 'features'
    | 'faqs'
    | 'testimonials'
    | 'team_members'
    | 'blog_categories'
    | 'social_links';
  /** Eloquent class (audit subject_type). */
  model: string;
  /** Legacy route base (audit action prefix). */
  routeBase: string;
  labels: [string, string];
  softDeletes: boolean;
  fields: ResourceField[];
};

/** The CmsResourceController subclasses, by URL slug. */
export const RESOURCES: Record<string, ResourceDef> = {
  services: {
    table: 'services',
    model: 'Service',
    routeBase: 'cms.services',
    labels: ['Service', 'Services'],
    softDeletes: true,
    fields: [
      {
        name: 'title',
        label: 'Title',
        type: 'text',
        rules: ['required', 'string', 'max:160'],
        col: true,
      },
      {
        name: 'slug',
        label: 'Slug',
        type: 'text',
        rules: ['nullable', 'string', 'max:180'],
        help: 'Leave blank to auto-generate from the title.',
      },
      {
        name: 'icon',
        label: 'Icon (Font Awesome class)',
        type: 'text',
        rules: ['nullable', 'string', 'max:60'],
        help: 'e.g. fa-book-open',
      },
      {
        name: 'excerpt',
        label: 'Short description',
        type: 'textarea',
        rules: ['nullable', 'string', 'max:400'],
      },
      {
        name: 'body',
        label: 'Full content',
        type: 'richtext',
        rules: ['nullable', 'string', 'max:100000'],
      },
      {
        name: 'image_url',
        label: 'Image',
        type: 'image',
        rules: ['nullable', 'string', 'max:255'],
      },
      SORT,
      FEATURED,
      VISIBLE,
    ],
  },
  features: {
    table: 'features',
    model: 'Feature',
    routeBase: 'cms.features',
    labels: ['Feature', 'Features'],
    softDeletes: false,
    fields: [
      {
        name: 'title',
        label: 'Title',
        type: 'text',
        rules: ['required', 'string', 'max:160'],
        col: true,
      },
      {
        name: 'icon',
        label: 'Icon (Font Awesome class)',
        type: 'text',
        rules: ['nullable', 'string', 'max:60'],
        help: 'e.g. fa-shield-halved',
      },
      {
        name: 'description',
        label: 'Description',
        type: 'textarea',
        rules: ['nullable', 'string', 'max:500'],
      },
      {
        name: 'color',
        label: 'Accent color',
        type: 'color',
        rules: ['nullable', 'string', 'max:20'],
      },
      SORT,
      VISIBLE,
    ],
  },
  faqs: {
    table: 'faqs',
    model: 'Faq',
    routeBase: 'cms.faqs',
    labels: ['FAQ', 'FAQs'],
    softDeletes: false,
    fields: [
      {
        name: 'question',
        label: 'Question',
        type: 'text',
        rules: ['required', 'string', 'max:320'],
        col: true,
      },
      {
        name: 'answer',
        label: 'Answer',
        type: 'textarea',
        rules: ['required', 'string', 'max:5000'],
      },
      {
        name: 'category',
        label: 'Category',
        type: 'text',
        rules: ['nullable', 'string', 'max:80'],
        col: true,
        help: 'Group questions into tabs.',
      },
      SORT,
      VISIBLE,
    ],
  },
  testimonials: {
    table: 'testimonials',
    model: 'Testimonial',
    routeBase: 'cms.testimonials',
    labels: ['Testimonial', 'Testimonials'],
    softDeletes: true,
    fields: [
      {
        name: 'name',
        label: 'Name',
        type: 'text',
        rules: ['required', 'string', 'max:120'],
        col: true,
      },
      {
        name: 'role',
        label: 'Role',
        type: 'text',
        rules: ['nullable', 'string', 'max:120'],
        col: true,
      },
      {
        name: 'company',
        label: 'Company / School',
        type: 'text',
        rules: ['nullable', 'string', 'max:120'],
      },
      {
        name: 'avatar_url',
        label: 'Avatar',
        type: 'image',
        rules: ['nullable', 'string', 'max:255'],
      },
      {
        name: 'quote',
        label: 'Quote',
        type: 'textarea',
        rules: ['required', 'string', 'max:2000'],
      },
      {
        name: 'rating',
        label: 'Rating (1-5)',
        type: 'number',
        rules: ['nullable', 'integer', 'min:1', 'max:5'],
        col: true,
      },
      { ...SORT, col: undefined },
      FEATURED,
      VISIBLE,
    ],
  },
  team: {
    table: 'team_members',
    model: 'TeamMember',
    routeBase: 'cms.team',
    labels: ['Team member', 'Team'],
    softDeletes: true,
    fields: [
      {
        name: 'name',
        label: 'Name',
        type: 'text',
        rules: ['required', 'string', 'max:120'],
        col: true,
      },
      {
        name: 'role',
        label: 'Role / Title',
        type: 'text',
        rules: ['nullable', 'string', 'max:120'],
        col: true,
      },
      {
        name: 'photo_url',
        label: 'Photo',
        type: 'image',
        rules: ['nullable', 'string', 'max:255'],
      },
      {
        name: 'bio',
        label: 'Bio',
        type: 'textarea',
        rules: ['nullable', 'string', 'max:2000'],
      },
      SORT,
      VISIBLE,
    ],
  },
  categories: {
    table: 'blog_categories',
    model: 'BlogCategory',
    routeBase: 'cms.categories',
    labels: ['Category', 'Categories'],
    softDeletes: false,
    fields: [
      {
        name: 'name',
        label: 'Name',
        type: 'text',
        rules: ['required', 'string', 'max:120'],
        col: true,
      },
      {
        name: 'slug',
        label: 'Slug',
        type: 'text',
        rules: ['nullable', 'string', 'max:140'],
        help: 'Leave blank to auto-generate.',
        col: true,
      },
      {
        name: 'description',
        label: 'Description',
        type: 'textarea',
        rules: ['nullable', 'string', 'max:320'],
      },
      { ...SORT, col: undefined },
      VISIBLE,
    ],
  },
  social: {
    table: 'social_links',
    model: 'SocialLink',
    routeBase: 'cms.social',
    labels: ['Social link', 'Social Links'],
    softDeletes: false,
    fields: [
      {
        name: 'platform',
        label: 'Platform',
        type: 'text',
        rules: ['required', 'string', 'max:40'],
        col: true,
        help: 'facebook, x, instagram, youtube, linkedin',
      },
      {
        name: 'url',
        label: 'URL',
        type: 'text',
        rules: ['required', 'url', 'max:255'],
        col: true,
      },
      {
        name: 'icon',
        label: 'Icon (Font Awesome class)',
        type: 'text',
        rules: ['nullable', 'string', 'max:60'],
        help: 'e.g. fab fa-instagram',
      },
      {
        name: 'label',
        label: 'Label',
        type: 'text',
        rules: ['nullable', 'string', 'max:80'],
      },
      SORT,
      VISIBLE,
    ],
  },
};
