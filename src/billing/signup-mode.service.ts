import { Inject, Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { ApiException } from '../common/http/api.exception';
import { DB, type Db } from '../db/db';
import { integration_settings } from '../db/schema';
import { IntegrationSettingsService } from '../integrations/integration-settings.service';
import { demoBillingAllowed, RazorpayGateway } from './gateways';

/**
 * not in legacy (2026-12-03): how a student who signs up from the pricing page
 * starts. `trial`: the plan's free trial, pay later (as before). `direct`: no
 * trial; sign-up goes straight to checkout and access starts once paid.
 */
export const SIGNUP_MODES = ['trial', 'direct'] as const;
export type SignupMode = (typeof SIGNUP_MODES)[number];

/** Student checkout can take a payment: `live` (Razorpay keys), `demo` (no keys, demo checkout allowed) or neither. */
export type PaymentReadiness = 'live' | 'demo' | 'unavailable';

/**
 * The `integration_settings` row that keeps the switch (settings `{mode}`, no
 * secrets). Not a provider: it is not listed or edited under Integrations,
 * whose save rewrites a provider's every plain field.
 */
const ROW = 'signup';

/**
 * The super admin's sign-up switch (PMS). Read from the database on every use,
 * like IntegrationSettingsService, so a change applies at once everywhere.
 */
@Injectable()
export class SignupModeService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly integrations: IntegrationSettingsService,
  ) {}

  private async stored() {
    const row = await this.db.query.integration_settings.findFirst({
      where: eq(integration_settings.provider, ROW),
    });
    const mode: SignupMode =
      row?.settings.mode === 'direct' ? 'direct' : 'trial';
    return { mode, updated_at: row?.updated_at ?? null };
  }

  /** What student checkout (checkout.controller.ts) can do right now: it pays through Razorpay only. */
  async paymentReadiness(): Promise<PaymentReadiness> {
    const cfg = await this.integrations.get('payments');
    if (new RazorpayGateway(this.db, cfg).isConfigured()) return 'live';
    return demoBillingAllowed(cfg) ? 'demo' : 'unavailable';
  }

  /**
   * The mode in effect. `direct` falls back to `trial` while checkout can't
   * take a payment (e.g. the gateway was removed later), so a new student is
   * never left with no access and no way to pay.
   */
  async mode(): Promise<SignupMode> {
    const { mode } = await this.stored();
    if (mode === 'trial') return 'trial';
    return (await this.paymentReadiness()) === 'unavailable'
      ? 'trial'
      : 'direct';
  }

  /** For the PMS card: the saved choice, what applies, and why. */
  async view() {
    const [{ mode, updated_at }, payments] = await Promise.all([
      this.stored(),
      this.paymentReadiness(),
    ]);
    return {
      mode,
      effective_mode:
        mode === 'direct' && payments === 'unavailable' ? 'trial' : mode,
      payments,
      updated_at: updated_at?.toISOString() ?? null,
    };
  }

  /** Saves the switch. `direct` needs a way to pay (422 otherwise). */
  async set(mode: SignupMode, userId: bigint | null) {
    if (
      mode === 'direct' &&
      (await this.paymentReadiness()) === 'unavailable'
    ) {
      throw new ApiException(
        'Set up Razorpay under Integrations before turning on direct payment.',
        422,
        'payment_unavailable',
      );
    }
    const values = {
      settings: { mode },
      secrets: {},
      updated_by: userId,
      updated_at: new Date(),
    };
    await this.db
      .insert(integration_settings)
      .values({ provider: ROW, ...values })
      .onConflictDoUpdate({
        target: integration_settings.provider,
        set: values,
      });
    return this.view();
  }
}
