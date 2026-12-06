/**
 * not in legacy (2026-12-06): the one list of WhatsApp templates (CM.com). Each key is
 * a `whatsapp` integration field holding the approved template's name. `variables`
 * are the body variables in order ({{1}}, {{2}}, …): every send builds its params
 * through `templateParams()`, and the admin panel shows this list, so code, panel
 * and the text submitted for approval can't drift.
 */
export interface WhatsappTemplateDef {
  label: string;
  category: 'utility' | 'authentication';
  variables: string[];
  /** The last variables from this index on are sent only when a condition holds (see `note`). */
  optional_from?: number;
  note?: string;
  when: string;
}

export const WHATSAPP_TEMPLATES = {
  test_template: {
    label: 'Test message',
    category: 'utility',
    variables: [],
    when: 'The "Send test WhatsApp" button on this page.',
  },
  verify_template: {
    label: 'Verification code',
    category: 'authentication',
    variables: ['Code'],
    note: 'The copy-code button receives the same code.',
    when: 'Phone sign-in (OTP), sign-up and phone verification codes.',
  },
  invite_template: {
    label: 'Invite',
    category: 'utility',
    variables: ['Name', 'School', 'Invite link', 'App link'],
    optional_from: 3,
    note: '{{4}} is sent only when the switch below ("Invite template has {{4}}") is on.',
    when: 'A student, teacher or parent is invited (or the invite is resent).',
  },
  payment_template: {
    label: 'Payment confirmation',
    category: 'utility',
    variables: ['Name', 'Amount', 'Plan', 'Invoice number'],
    when: 'A payment succeeds.',
  },
  invoice_template: {
    label: 'Invoice',
    category: 'utility',
    variables: ['Name', 'Invoice number', 'Amount', 'Download link'],
    when: 'A payment succeeds (the invoice link is valid for 7 days).',
  },
  welcome_template: {
    label: 'Welcome',
    category: 'utility',
    variables: ['Name', 'App link'],
    when: 'After a self sign-up. Follows the "Welcome" email switch in Web Studio → Emails.',
  },
  password_changed_template: {
    label: 'Password changed',
    category: 'utility',
    variables: ['Name', 'Time', 'Reset link'],
    when: 'A password was changed or reset by the user. Follows the "Password changed" email switch.',
  },
  account_ready_template: {
    label: 'Account ready',
    category: 'utility',
    variables: ['Name', 'School', 'Sign-in link'],
    when: 'An administrator or teacher created the account with a password. Follows the "Account created" email switch.',
  },
  payment_failed_template: {
    label: 'Payment failed',
    category: 'utility',
    variables: ['Name', 'Amount', 'Plan', 'Retry link'],
    when: 'A payment failed. Follows the "Payment failed" email switch.',
  },
  plan_reminder_template: {
    label: 'Plan ending soon',
    category: 'utility',
    variables: ['Name', 'Plan', 'End date', 'Renew link'],
    when: '7 and 1 days before a paid plan ends. Follows the "Plan reminders" email switch.',
  },
  plan_ended_template: {
    label: 'Plan ended',
    category: 'utility',
    variables: ['Name', 'Plan', 'Renew link'],
    when: 'A paid plan has ended. Follows the "Plan reminders" email switch.',
  },
  plan_activated_template: {
    label: 'Plan activated',
    category: 'utility',
    variables: ['Name', 'Plan', 'Valid until', 'Link'],
    when: 'A school plan is switched on without a payment. Follows the "Plan activated" email switch.',
  },
} as const satisfies Record<string, WhatsappTemplateDef>;

export type WhatsappTemplateKey = keyof typeof WHATSAPP_TEMPLATES;

/** The body params of a send, checked against the registry (throws when the count is wrong). */
export function templateParams(
  key: WhatsappTemplateKey,
  values: string[],
): string[] {
  const def: WhatsappTemplateDef = WHATSAPP_TEMPLATES[key];
  const max = def.variables.length;
  if (values.length > max || values.length < (def.optional_from ?? max))
    throw new Error(
      `WhatsApp template ${key} takes ${max} variables, got ${values.length}`,
    );
  return values;
}
