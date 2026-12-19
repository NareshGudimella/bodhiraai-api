import type { Db } from '../db/db';
import type { IntegrationSettingsService } from '../integrations/integration-settings.service';
import type { PaymentsConfig } from '../integrations/integrations';
import { SignupModeService } from './signup-mode.service';

const payments = (over: Partial<PaymentsConfig> = {}): PaymentsConfig => ({
  gateway: 'none',
  razorpay_merchant_id: null,
  razorpay_key_id: null,
  razorpay_key_secret: null,
  razorpay_webhook_secret: null,
  stripe_secret: null,
  stripe_webhook_secret: null,
  allow_demo: false,
  ...over,
});
const LIVE = payments({
  gateway: 'razorpay',
  razorpay_key_id: 'rzp_test_1',
  razorpay_key_secret: 's',
});

function make(saved: 'trial' | 'direct' | null, cfg: PaymentsConfig) {
  const writes: unknown[] = [];
  const db = {
    query: {
      integration_settings: {
        findFirst: () =>
          Promise.resolve(
            saved
              ? { settings: { mode: saved }, updated_at: new Date(0) }
              : undefined,
          ),
      },
    },
    insert: () => ({
      values: (v: unknown) => ({
        onConflictDoUpdate: () => {
          writes.push(v);
          return Promise.resolve();
        },
      }),
    }),
  } as unknown as Db;
  const integrations = {
    get: () => Promise.resolve(cfg),
  } as unknown as IntegrationSettingsService;
  return { svc: new SignupModeService(db, integrations), writes };
}

describe('SignupModeService (PMS sign-up switch, not in legacy)', () => {
  const env = process.env.NODE_ENV;
  afterEach(() => {
    process.env.NODE_ENV = env;
  });

  it('defaults to the free trial when nothing is saved', async () => {
    expect(await make(null, LIVE).svc.mode()).toBe('trial');
  });

  it('applies direct payment when Razorpay is connected', async () => {
    const { svc } = make('direct', LIVE);
    expect(await svc.mode()).toBe('direct');
    expect(await svc.view()).toMatchObject({
      mode: 'direct',
      effective_mode: 'direct',
      payments: 'live',
    });
  });

  it('falls back to the trial in production while no gateway can take payment', async () => {
    process.env.NODE_ENV = 'production';
    const { svc } = make('direct', payments());
    expect(await svc.mode()).toBe('trial');
    expect(await svc.view()).toMatchObject({
      mode: 'direct',
      effective_mode: 'trial',
      payments: 'unavailable',
    });
  });

  it('allows direct payment with demo checkout outside production', async () => {
    process.env.NODE_ENV = 'development';
    expect(await make('direct', payments()).svc.mode()).toBe('direct');
  });

  it('refuses to turn on direct payment without a way to pay', async () => {
    process.env.NODE_ENV = 'production';
    const { svc, writes } = make('trial', payments());
    await expect(svc.set('direct', 1n)).rejects.toMatchObject({
      status: 422,
    });
    expect(writes).toHaveLength(0);
  });

  it('saves the switch with no secrets', async () => {
    const { svc, writes } = make('trial', LIVE);
    await svc.set('direct', 7n);
    expect(writes[0]).toMatchObject({
      provider: 'signup',
      settings: { mode: 'direct' },
      secrets: {},
      updated_by: 7n,
    });
  });
});
