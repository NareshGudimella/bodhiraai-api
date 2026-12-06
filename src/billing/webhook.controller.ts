import { Controller, Inject, Logger, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { Public } from '../common/decorators/auth.decorators';
import { LIMITS, RateLimit } from '../common/decorators/rate-limit';
import { DB, type Db } from '../db/db';
import { payment_events } from '../db/schema';
import { BillingService } from './billing.service';
import { dig } from './gateways';
import { IndividualPayments } from './individual-payments';
import { InvoiceService } from './invoice.service';

/** Webhook rejections that are about the request itself (safe to tell the sender). */
const CLIENT_SAFE =
  /^(Invalid (Razorpay|Stripe) signature|Malformed (Razorpay event|Stripe-Signature)|Stripe webhook timestamp drift)$/;

/** Verification failures about the signature (or its secret) rather than the body. */
const SIGNATURE_PROBLEM =
  /^(Invalid (Razorpay|Stripe) signature|Malformed Stripe-Signature|Stripe webhook timestamp drift|(Razorpay|Stripe) webhook secret not set)$/;
/**
 * Port of App\Http\Controllers\WebhookController. Same URLs as legacy
 * (`/webhooks/{razorpay,stripe}`, outside /api/v1) and the same bare JSON
 * replies. The body arrives as raw bytes (app.setup.ts) so the HMAC covers
 * the exact payload.
 */
@Controller('webhooks')
@Public()
export class WebhookController {
  private readonly logger = new Logger('Webhooks');

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly billing: BillingService,
    private readonly individual: IndividualPayments,
    private readonly invoices: InvoiceService,
  ) {}

  @Post('razorpay')
  @RateLimit(LIMITS.webhooks)
  razorpay(@Req() req: Request, @Res() res: Response) {
    return this.handle(
      'razorpay',
      'Razorpay',
      'x-razorpay-signature',
      'event',
      req,
      res,
    );
  }

  @Post('stripe')
  @RateLimit(LIMITS.webhooks)
  stripe(@Req() req: Request, @Res() res: Response) {
    return this.handle(
      'stripe',
      'Stripe',
      'stripe-signature',
      'type',
      req,
      res,
    );
  }

  private async handle(
    name: 'razorpay' | 'stripe',
    label: string,
    header: string,
    typeKey: string,
    req: Request,
    res: Response,
  ) {
    const payload = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
    const sig = req.headers[header];
    const signature = Array.isArray(sig) ? (sig[0] ?? '') : (sig ?? '');
    const gateway = await this.billing.gateway(name);
    let event: Record<string, unknown> | null = null;
    try {
      event = gateway.verifyWebhook(payload, signature);
      const payment = await gateway.applyEvent(event);
      // not in legacy (2026-12-05): a paid individual (student) order completes its subscription.
      if (
        payment?.kind === 'individual' &&
        payment.status === 'paid' &&
        (event.event === 'payment.captured' || event.event === 'order.paid')
      ) {
        await this.individual.applyWebhook(payment);
      }
      // not in legacy (2026-12-05): a paid school payment gets its invoice (once; delivery never fails the webhook).
      if (payment?.kind === 'school' && payment.status === 'paid')
        await this.invoices.issueForSchoolPaymentSafe(payment);
      // not in legacy (2026-12-06): the payer hears about the first failure, in the background.
      if (payment && 'just_failed' in payment)
        void this.invoices.notifyPaymentFailed(payment);
      this.logger.log(
        `${label} webhook applied: event=${JSON.stringify(event[typeKey] ?? null)} payment_id=${String(payment?.id ?? null)}`,
      );
      await this.record(
        name,
        event,
        typeKey,
        true,
        payment ? 'applied' : 'ignored',
      );
      res.status(200).json({ ok: true });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.logger.warn(`${label} webhook rejected: ${msg}`);
      // Verification failures are `rejected`; anything after it is an `error`.
      await this.record(
        name,
        event,
        typeKey,
        !SIGNATURE_PROBLEM.test(msg),
        event ? 'error' : 'rejected',
        event ? 'Processing failed (see the server log)' : msg,
      );
      // security: not in legacy: only signature/format problems are echoed; config
      // and database errors ("… webhook secret not set") stay in the server log.
      res.status(400).json({
        ok: false,
        error: CLIENT_SAFE.test(msg) ? msg : 'Webhook rejected.',
      });
    }
  }

  /**
   * not in legacy (2026-12-05): one payment_events row per delivery for the
   * payment status dashboard: ids and outcome only, never the payload.
   */
  private async record(
    gateway: string,
    event: Record<string, unknown> | null,
    typeKey: string,
    signatureOk: boolean,
    outcome: 'applied' | 'ignored' | 'rejected' | 'error',
    error: string | null = null,
  ) {
    const text = (v: unknown) =>
      typeof v === 'string' && v ? v.slice(0, 255) : null;
    const razor = gateway === 'razorpay';
    try {
      await this.db.insert(payment_events).values({
        gateway,
        event: text(event?.[typeKey]) ?? 'unknown',
        order_id: text(
          razor
            ? (dig(event, 'payload', 'payment', 'entity', 'order_id') ??
                dig(event, 'payload', 'order', 'entity', 'id'))
            : dig(event, 'data', 'object', 'id'),
        ),
        payment_id: text(
          razor
            ? dig(event, 'payload', 'payment', 'entity', 'id')
            : dig(event, 'data', 'object', 'payment_intent'),
        ),
        signature_ok: signatureOk,
        outcome,
        error: error ? error.slice(0, 500) : null,
        created_at: new Date(),
      });
    } catch (e) {
      this.logger.warn(`payment_events insert failed: ${String(e)}`);
    }
  }
}
