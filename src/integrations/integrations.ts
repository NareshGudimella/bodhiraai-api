/**
 * not in legacy: the providers configured in the super admin panel
 * (Integrations), their fields and validation. Legacy (and this API until
 * 2026-11-25) read these from the environment; now only the panel counts.
 * Test-only knobs stay in the environment and can't be set here:
 * R2_ENDPOINT, MSG91_API_BASE, CM_API_BASE, RAZORPAY_API_BASE,
 * ANTHROPIC_BASE_URL (read by the Anthropic SDK).
 */

type Value = string | number | boolean | null;

interface FieldDef {
  /** Write-only: stored encrypted, never returned (`<field>_set` instead). */
  secret?: true;
  type?: 'int' | 'bool';
  /** Laravel rules for PUT (laravelValidate). */
  rules: string[];
  default?: Value;
}

const str = (max: number) => ['nullable', 'string', `max:${max}`];
const secret = (max = 500): FieldDef => ({ secret: true, rules: str(max) });
const BUCKET = [...str(63), 'regex:/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/'];

export const PROVIDERS = {
  /** File storage: Cloudflare R2 or AWS S3 (uploads need it; StorageService). */
  storage: {
    /** Cloudflare R2: the endpoint is https://<account_id>.r2.cloudflarestorage.com. */
    account_id: { rules: [...str(64), 'regex:/^[A-Za-z0-9]+$/'] },
    /** not in legacy (2026-11-30): AWS S3 instead of R2, e.g. ap-south-1 (R2 uses `auto`). */
    region: { rules: [...str(32), 'regex:/^[a-z0-9-]+$/'] },
    /** Optional: another S3-compatible server (e.g. MinIO for local development). */
    endpoint: { rules: ['nullable', 'url', 'max:190'] },
    access_key_id: { rules: str(190) },
    secret_access_key: secret(),
    bucket: { rules: BUCKET },
    public_url: { rules: ['nullable', 'url', 'max:190'] },
    private_bucket: { rules: [...BUCKET, 'different:bucket'] },
    /** Optional: lesson video uploads waiting for transcoding; else the private bucket. */
    video_bucket: {
      rules: [...BUCKET, 'different:bucket', 'different:private_bucket'],
    },
  },
  /** MSG91 OTP API: phone sign-in codes. */
  sms: {
    enabled: { type: 'bool', rules: ['required', 'boolean'], default: false },
    auth_key: secret(200),
    sender_id: { rules: [...str(11), 'regex:/^[A-Za-z0-9]+$/'] },
    template_id: {
      rules: ['required_if:enabled,1', ...str(64), 'regex:/^[A-Za-z0-9]+$/'],
    },
  },
  /**
   * not in legacy (2026-12-05): WhatsApp through CM.com Business Messaging
   * (cm-whatsapp.client.ts). Outside the 24-hour customer window WhatsApp
   * only delivers approved templates.
   */
  whatsapp: {
    enabled: { type: 'bool', rules: ['required', 'boolean'], default: false },
    /** CM.com account id (for reference in the CM.com portal; sending uses the API key). */
    account_id: { rules: [...str(64), 'regex:/^[A-Za-z0-9-]+$/'] },
    /** The CM.com product token, sent as X-CM-PRODUCTTOKEN. */
    api_key: secret(200),
    /** The WhatsApp template namespace (facebook_namespace_id). */
    namespace: {
      rules: ['required_if:enabled,1', ...str(64), 'regex:/^[A-Za-z0-9_-]+$/'],
    },
    /** The WhatsApp Business number messages come from. CM.com requires it (`from`; HTTP 400 "No from field was found" without it). */
    sender: {
      rules: [
        'required_if:enabled,1',
        ...str(20),
        'regex:/^\\+?[0-9][0-9 -]{7,18}$/',
      ],
    },
    /** An approved template for the panel's test message (no parameters). */
    test_template: { rules: [...str(100), 'regex:/^[a-z0-9_]+$/'] },
    /** not in legacy (2026-12-05): the student invite template; body variables {{1}} name, {{2}} school, {{3}} link. */
    invite_template: { rules: [...str(100), 'regex:/^[a-z0-9_]+$/'] },
    /** not in legacy (2026-12-06): the invite template also has {{4}}, the app install link. */
    invite_app_link: {
      type: 'bool',
      rules: ['nullable', 'boolean'],
      default: false,
    },
    /** not in legacy (2026-12-05): payment confirmation; body variables {{1}} name, {{2}} amount with ₹, {{3}} plan, {{4}} invoice number. */
    payment_template: { rules: [...str(100), 'regex:/^[a-z0-9_]+$/'] },
    /** not in legacy (2026-12-05): the invoice; body variables {{1}} name, {{2}} invoice number, {{3}} amount, {{4}} download link. */
    invoice_template: { rules: [...str(100), 'regex:/^[a-z0-9_]+$/'] },
    /** not in legacy (2026-12-06): the verification code (WhatsApp authentication template); body variable {{1}} the code, and the copy-code button gets it too. */
    verify_template: { rules: [...str(100), 'regex:/^[a-z0-9_]+$/'] },
    /** not in legacy (2026-12-06): one optional template per transactional email event (whatsapp-templates.ts). Empty: no WhatsApp for it. */
    welcome_template: { rules: [...str(100), 'regex:/^[a-z0-9_]+$/'] },
    password_changed_template: { rules: [...str(100), 'regex:/^[a-z0-9_]+$/'] },
    account_ready_template: { rules: [...str(100), 'regex:/^[a-z0-9_]+$/'] },
    payment_failed_template: { rules: [...str(100), 'regex:/^[a-z0-9_]+$/'] },
    plan_reminder_template: { rules: [...str(100), 'regex:/^[a-z0-9_]+$/'] },
    plan_ended_template: { rules: [...str(100), 'regex:/^[a-z0-9_]+$/'] },
    plan_activated_template: { rules: [...str(100), 'regex:/^[a-z0-9_]+$/'] },
    language: {
      rules: [...str(10), 'regex:/^[a-z]{2}(_[A-Z]{2})?$/'],
      default: 'en',
    },
  },
  /**
   * not in legacy (2026-12-06): push notifications through Firebase Cloud Messaging
   * (fcm.client.ts). `service_account` is the JSON key file's content.
   */
  firebase: {
    enabled: { type: 'bool', rules: ['required', 'boolean'], default: false },
    project_id: {
      rules: ['required_if:enabled,1', ...str(40), 'regex:/^[a-z0-9-]{4,40}$/'],
    },
    service_account: secret(5000),
    /** Derived from the service account on save (never from input); shown as "Configured · <email>". */
    client_email: { rules: ['nullable', 'string', 'max:190'] },
  },
  payments: {
    gateway: {
      rules: ['required', 'in:razorpay,stripe,none'],
      default: 'none',
    },
    /** not in legacy (2026-12-05): for reference (support tickets, dashboard); the API doesn't use it. */
    razorpay_merchant_id: { rules: [...str(32), 'regex:/^[A-Za-z0-9]+$/'] },
    razorpay_key_id: { rules: [...str(190), 'regex:/^rzp_[A-Za-z0-9_]+$/'] },
    razorpay_key_secret: secret(),
    razorpay_webhook_secret: secret(),
    stripe_secret: secret(),
    stripe_webhook_secret: secret(),
    /** not in legacy: demo checkout (no payment) is refused in production unless this is on. */
    allow_demo: {
      type: 'bool',
      rules: ['nullable', 'boolean'],
      default: false,
    },
  },
  /** The AI tutor (Anthropic). */
  ai: {
    api_key: secret(),
    model: { rules: [...str(100), 'regex:/^[A-Za-z0-9._:@-]+$/'] },
    max_tokens: {
      type: 'int',
      rules: ['nullable', 'integer', 'min:1', 'max:64000'],
    },
    daily_token_limit: {
      type: 'int',
      rules: ['nullable', 'integer', 'min:1', 'max:100000000'],
    },
  },
} satisfies Record<string, Record<string, FieldDef>>;

export type Provider = keyof typeof PROVIDERS;
export const PROVIDER_NAMES = Object.keys(PROVIDERS) as Provider[];
export const isProvider = (p: unknown): p is Provider =>
  typeof p === 'string' && Object.hasOwn(PROVIDERS, p);

export const fieldsOf = (p: Provider) =>
  Object.entries(PROVIDERS[p]) as [string, FieldDef][];
export const secretFields = (p: Provider) =>
  fieldsOf(p)
    .filter(([, f]) => f.secret)
    .map(([name]) => name);

type S = string | null;
export interface StorageConfig {
  account_id: S;
  region: S;
  endpoint: S;
  access_key_id: S;
  secret_access_key: S;
  bucket: S;
  public_url: S;
  private_bucket: S;
  video_bucket: S;
}
export interface SmsConfig {
  enabled: boolean;
  auth_key: S;
  sender_id: S;
  template_id: S;
}
export interface WhatsappConfig {
  enabled: boolean;
  account_id: S;
  api_key: S;
  namespace: S;
  sender: S;
  test_template: S;
  invite_template: S;
  invite_app_link: boolean;
  payment_template: S;
  invoice_template: S;
  verify_template: S;
  welcome_template: S;
  password_changed_template: S;
  account_ready_template: S;
  payment_failed_template: S;
  plan_reminder_template: S;
  plan_ended_template: S;
  plan_activated_template: S;
  language: S;
}
export interface FirebaseConfig {
  enabled: boolean;
  project_id: S;
  service_account: S;
  client_email: S;
}
export interface PaymentsConfig {
  gateway: 'razorpay' | 'stripe' | 'none';
  razorpay_merchant_id: S;
  razorpay_key_id: S;
  razorpay_key_secret: S;
  razorpay_webhook_secret: S;
  stripe_secret: S;
  stripe_webhook_secret: S;
  allow_demo: boolean;
}
export interface AiConfig {
  api_key: S;
  model: S;
  max_tokens: number | null;
  daily_token_limit: number | null;
}
export interface Configs {
  storage: StorageConfig;
  sms: SmsConfig;
  whatsapp: WhatsappConfig;
  firebase: FirebaseConfig;
  payments: PaymentsConfig;
  ai: AiConfig;
}

/** The provider is usable (what the panel's "configured" badge shows). */
export function isConfigured<P extends Provider>(p: P, cfg: Configs[P]) {
  switch (p) {
    case 'storage': {
      const c = cfg as StorageConfig;
      return !!(
        (c.account_id || c.region || c.endpoint) &&
        c.access_key_id &&
        c.secret_access_key &&
        c.bucket &&
        c.public_url &&
        c.private_bucket
      );
    }
    case 'sms': {
      const c = cfg as SmsConfig;
      return c.enabled && !!c.auth_key && !!c.template_id;
    }
    case 'whatsapp': {
      const c = cfg as WhatsappConfig;
      return c.enabled && !!c.api_key && !!c.namespace;
    }
    case 'firebase': {
      const c = cfg as FirebaseConfig;
      return c.enabled && !!c.project_id && !!c.service_account;
    }
    case 'payments': {
      const c = cfg as PaymentsConfig;
      return c.gateway === 'stripe'
        ? !!c.stripe_secret
        : c.gateway === 'razorpay' &&
            !!c.razorpay_key_id &&
            !!c.razorpay_key_secret;
    }
    case 'ai':
      return !!(cfg as AiConfig).api_key;
  }
  return false;
}

/** Defaults for every field: what applies while nothing is saved. */
export function defaultsOf<P extends Provider>(p: P): Configs[P] {
  return Object.fromEntries(
    fieldsOf(p).map(([name, f]) => [name, f.default ?? null]),
  ) as unknown as Configs[P];
}

/** A request value in the field's stored form. */
export function coerce(f: FieldDef, v: unknown): Value {
  if (f.type === 'bool')
    return v === true || v === 1 || v === '1' || v === 'true';
  if (v === undefined || v === null || v === '') return f.default ?? null;
  if (f.type === 'int') return Number(v);
  if (typeof v === 'number') return String(v);
  return typeof v === 'string' ? v.trim() : null;
}

/** Error text for display: secrets masked, one line, bounded. */
export function sanitizeError(e: unknown, secrets: (string | null)[]): string {
  let text = e instanceof Error ? e.message : String(e);
  for (const s of secrets) {
    if (s && s.length >= 3) text = text.split(s).join('***');
  }
  text = text.replace(/\s+/g, ' ').trim();
  return text.length > 300 ? `${text.slice(0, 300)}…` : text || 'Unknown error';
}
