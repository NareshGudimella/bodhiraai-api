import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, asc, desc, eq } from 'drizzle-orm';
import { DB, type Db } from '../db/db';
import { schoolOf } from '../common/direct-school';
import { startsWithCi } from '../db/helpers';
import {
  invoices as invoicesTable,
  parent_student as parentStudentTable,
  payments as paymentsTable,
  plans as plansTable,
  schools as schoolsTable,
  users as usersTable,
} from '../db/schema';
import type {
  invoices,
  payments,
  plans,
  subscriptions,
  users,
} from '../db/types';
import { dirtyFields } from '../common/http/eloquent';
import {
  iso8601,
  numberFormat,
  phpJsonDecode,
  phpJsonEncode,
} from '../common/http/laravel';
import { JobsService, logSafe } from '../jobs/jobs.service';
import { cmNumber, CmWhatsappClient } from '../integrations/cm-whatsapp.client';
import { templateParams } from '../integrations/whatsapp-templates';
import { MailService } from '../mail/mail.service';
import { NoticeMail } from '../mail/notice-mail.service';
import { NotificationService } from '../notification/notification.service';
import { StorageService } from '../storage/storage.service';
import { gstOn, pricePaiseFor } from './billing.constants';
import { signInvoiceLink } from './invoice-link';
import { mjY, renderInvoicePdf } from './invoice-pdf';

/** not in legacy (2026-12-05): what lists show of an invoice's delivery (the error text only for staff). */
export const deliveryState = (i: invoices, withError = false) => ({
  email_sent_at: iso8601(i.email_sent_at),
  whatsapp_sent_at: iso8601(i.whatsapp_sent_at),
  failed: !!i.delivery_error,
  ...(withError && { error: i.delivery_error }),
});

/** Port of App\Services\InvoiceService. */
@Injectable()
export class InvoiceService {
  private readonly logger = new Logger('InvoiceService');

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly storage: StorageService,
    private readonly mail: MailService,
    private readonly jobs: JobsService,
    private readonly whatsapp: CmWhatsappClient,
    private readonly notifications: NotificationService,
    private readonly notices: NoticeMail,
  ) {
    jobs.handle('invoice', (d: { invoice: string }, { final }) =>
      this.deliver(BigInt(d.invoice), !final),
    );
  }

  /** Invoice::nextNumber(): BDH-INV-<year>-<5-digit sequence>. */
  async nextNumber() {
    const prefix = `BDH-INV-${new Date().getUTCFullYear()}-`;
    const last = await this.db.query.invoices.findFirst({
      where: startsWithCi(invoicesTable.number, prefix),
      orderBy: [desc(invoicesTable.id)],
      columns: { number: true },
    });
    const seq = last
      ? (parseInt(last.number.slice(prefix.length), 10) || 0) + 1
      : 1;
    return prefix + String(seq).padStart(5, '0');
  }

  /** Create a pending Invoice row from a paid Subscription. */
  async issue(
    subscription: subscriptions,
    plan: plans,
    cycle: string,
    buyer: users,
    bps: number, // not in legacy (2026-12-05): GST as charged (Web Studio → Billing)
  ) {
    const base = pricePaiseFor(plan, cycle); // pre-tax, in paise
    const tax = gstOn(base, bps);
    const now = new Date();
    const [row] = await this.db
      .insert(invoicesTable)
      .values({
        number: await this.nextNumber(),
        user_id: buyer.id,
        // not in legacy: a Bodhira Direct buyer's invoice has no school, like B2C.
        school_id: await schoolOf(this.db, buyer),
        subscription_id: subscription.id,
        plan_key: plan.key,
        plan_name: plan.name,
        cycle,
        amount_paise: BigInt(base),
        tax_rate_bps: bps,
        tax_paise: BigInt(tax),
        total_paise: BigInt(base + tax),
        currency: 'INR',
        status: 'pending',
        issued_at: now,
        billing_name: buyer.name,
        billing_email: buyer.email,
        created_at: now,
        updated_at: now,
      })
      .returning();
    return row;
  }

  /**
   * Mark an invoice paid, link the payment, and generate the PDF + email.
   * not in legacy: with REDIS_URL the PDF and email are an `invoice` job, so
   * the returned row has no `pdf_path` yet (the download renders it on demand
   * meanwhile); without it they happen here, before returning, as before.
   */
  async markPaid(invoice: invoices, paymentId: bigint | null = null) {
    invoice = await this.save(invoice, {
      status: 'paid',
      paid_at: new Date(),
      payment_id: paymentId,
    });
    await this.notifyPaid(invoice);
    // not in legacy (2026-12-05): a delivery failure never fails the payment.
    await this.jobs
      .run(
        'invoice',
        { invoice: String(invoice.id) },
        { jobId: `invoice-${invoice.id}`, inline: 'await' },
      )
      .catch((e: unknown) =>
        this.logger.error(`Invoice ${invoice.number} job: ${logSafe(e)}`),
      );
    const fresh = await this.db.query.invoices.findFirst({
      where: eq(invoicesTable.id, invoice.id),
    });
    if (!fresh) throw new Error('No invoices found');
    return fresh;
  }

  /**
   * The `invoice` job: the PDF, then the email and WhatsApp to every
   * registered recipient, each recipient once (`delivered_to`), so a retry
   * repeats none. `strict` (every queued attempt but the last) throws on
   * failure so the job is retried; otherwise a failed PDF still sends the
   * email without it and failures are logged and kept in `delivery_error`.
   * not in legacy (2026-12-05): school invoices, several recipients, WhatsApp.
   */
  async deliver(id: bigint, strict = false) {
    let invoice = await this.db.query.invoices.findFirst({
      where: eq(invoicesTable.id, id),
    });
    if (!invoice) return;
    if (!invoice.pdf_path) invoice = await this.generatePdf(invoice, strict);
    const to = await this.recipients(invoice);
    const done = new Set<string>(
      (phpJsonDecode(invoice.delivered_to ?? '[]') as string[] | null) ?? [],
    );
    const errors: string[] = [];
    const sent = async (key: string) => {
      done.add(key);
      invoice = await this.save(invoice!, {
        delivered_to: JSON.stringify([...done]),
      });
    };
    let pdf: Buffer | null | undefined;
    for (const address of to.emails) {
      const key = `e:${address.toLowerCase()}`;
      if (done.has(key)) continue;
      try {
        if (pdf === undefined)
          pdf = invoice.pdf_path
            ? await this.storage.getPrivate(invoice.pdf_path)
            : null;
        await this.mail.send({
          to: { address, name: to.name },
          subject: `Payment received · Bodhira invoice ${invoice.number}`,
          text: await this.plainTextBody(invoice, to.name),
          attachments: pdf
            ? [
                {
                  filename: `${invoice.number}.pdf`,
                  content: pdf,
                  contentType: 'application/pdf',
                },
              ]
            : [],
        });
        await sent(key);
      } catch (e) {
        errors.push(`Email: ${logSafe(e)}`);
      }
    }
    const cfg = to.phones.length ? await this.whatsapp.active() : null;
    const total = `₹${numberFormat(Number(invoice.total_paise) / 100, 2)}`;
    const msgs = cfg
      ? ([
          [
            'p',
            cfg.payment_template,
            templateParams('payment_template', [
              to.name,
              total,
              invoice.plan_name,
              invoice.number,
            ]),
          ],
          [
            'i',
            cfg.invoice_template,
            templateParams('invoice_template', [
              to.name,
              invoice.number,
              total,
              signInvoiceLink(invoice.public_id),
            ]),
          ],
        ] as const)
      : [];
    for (const phone of to.phones)
      for (const [kind, template, params] of msgs) {
        const key = `w:${cmNumber(phone)}:${kind}`;
        if (!template || done.has(key)) continue;
        try {
          await this.whatsapp.sendTemplate(cfg!, phone, template, [...params]);
          await sent(key);
        } catch (e) {
          errors.push(`WhatsApp: ${logSafe(e)}`);
        }
      }
    const reached = (c: string) => [...done].some((k) => k.startsWith(c));
    invoice = await this.save(invoice, {
      email_sent_at:
        invoice.email_sent_at ?? (reached('e:') ? new Date() : null),
      whatsapp_sent_at:
        invoice.whatsapp_sent_at ?? (reached('w:') ? new Date() : null),
      delivery_error: errors.length ? [...new Set(errors)].join('; ') : null,
    });
    if (errors.length) {
      if (strict) throw new Error(errors[0]);
      this.logger.warn(`Invoice ${invoice.number} delivery: ${errors[0]}`);
    }
  }

  /**
   * not in legacy (2026-12-05): who hears about this invoice. A student: their
   * email and phone, else their parents'. An institution: its own email and
   * phone plus its active admins'. Deduped (emails case-insensitively, phones
   * by CM.com's number form); phones that can't be a number are dropped.
   */
  async recipients(
    invoice: Pick<
      invoices,
      'billing_email' | 'billing_name' | 'user_id' | 'school_id'
    >,
  ) {
    const emails: (string | null)[] = [invoice.billing_email];
    const phones: (string | null)[] = [];
    let name = invoice.billing_name ?? '';
    if (invoice.user_id) {
      const user = await this.db.query.users.findFirst({
        where: eq(usersTable.id, invoice.user_id),
        columns: { name: true, email: true, phone: true },
      });
      name ||= user?.name ?? '';
      emails.push(user?.email ?? null);
      phones.push(user?.phone ?? null);
      if (!emails.some(Boolean) || !phones.some(Boolean)) {
        const parents = await this.db
          .select({ email: usersTable.email, phone: usersTable.phone })
          .from(parentStudentTable)
          .innerJoin(
            usersTable,
            eq(usersTable.id, parentStudentTable.parent_id),
          )
          .where(
            and(
              eq(parentStudentTable.student_id, invoice.user_id),
              eq(usersTable.status, 'active'),
            ),
          );
        if (!emails.some(Boolean)) emails.push(...parents.map((x) => x.email));
        if (!phones.some(Boolean)) phones.push(...parents.map((x) => x.phone));
      }
    } else if (invoice.school_id) {
      const school = await this.db.query.schools.findFirst({
        where: eq(schoolsTable.id, invoice.school_id),
        columns: { email: true, phone: true },
      });
      emails.push(school?.email ?? null);
      phones.push(school?.phone ?? null);
      for (const a of await this.schoolAdmins(invoice.school_id)) {
        emails.push(a.email);
        phones.push(a.phone);
      }
    }
    const seen = new Set<string>();
    const uniq = (list: (string | null)[], norm: (v: string) => string) =>
      list.filter((v): v is string => {
        const k = v ? norm(v) : '';
        return !!k && !seen.has(k) && !!seen.add(k);
      });
    const em = uniq(emails, (v) => `e${v.trim().toLowerCase()}`);
    const ph = uniq(phones, (v) => {
      const d = v.replace(/\D/g, '');
      return d.length >= 10 ? `p${cmNumber(v)}` : '';
    });
    return { name, emails: em.map((v) => v.trim()), phones: ph };
  }

  /** not in legacy (2026-12-06): "payment failed" email to who the invoice would go to (the student, or the school's admins). Background, never throws. */
  async notifyPaymentFailed(payment: payments) {
    const to = await this.recipients({
      billing_email: null,
      billing_name: null,
      user_id: payment.kind === 'individual' ? payment.user_id : null,
      school_id: payment.kind === 'individual' ? null : payment.school_id,
    }).catch(() => null);
    if (to) await this.notices.paymentFailed(payment, to);
  }

  private schoolAdmins(schoolId: bigint) {
    return this.db
      .select({
        id: usersTable.id,
        email: usersTable.email,
        phone: usersTable.phone,
      })
      .from(usersTable)
      .where(
        and(
          eq(usersTable.school_id, schoolId),
          eq(usersTable.role, 'admin'),
          eq(usersTable.status, 'active'),
        ),
      )
      .orderBy(asc(usersTable.id));
  }

  /** not in legacy (2026-12-05): "Payment received" in the app, for the student or the institution's admins. Never fails the payment. */
  private async notifyPaid(invoice: invoices) {
    try {
      const ids = invoice.user_id
        ? [invoice.user_id]
        : invoice.school_id
          ? (await this.schoolAdmins(invoice.school_id)).map((a) => a.id)
          : [];
      await this.notifications.notifyMany(ids, 'PaymentReceived', {
        type: 'payment.received',
        icon: '💳',
        title: 'Payment received',
        body: `Payment received — invoice ${invoice.number}`,
        meta: { invoice_id: Number(invoice.id) },
      });
    } catch (e) {
      this.logger.warn(`Payment notification failed: ${logSafe(e)}`);
    }
  }

  /**
   * not in legacy (2026-12-05): the invoice of a paid school payment (gateway
   * webhook, or a manual grant with an amount). One per payment: the unique
   * `payment_id` makes a repeat return the existing invoice, delivering nothing
   * twice. The institution is billed what it paid: the GST in it is what the
   * order was created with (Web Studio → Billing, 0 % by default and for manual grants).
   */
  async issueForSchoolPayment(payment: payments, manual = false) {
    if (payment.status !== 'paid' || !payment.school_id) return null;
    if (payment.amount_paise <= 0n) return null;
    const existing = await this.db.query.invoices.findFirst({
      where: eq(invoicesTable.payment_id, payment.id),
    });
    if (existing) return existing;
    const school = await this.db.query.schools.findFirst({
      where: eq(schoolsTable.id, payment.school_id),
    });
    if (!school) return null;
    const plan = await this.db.query.plans.findFirst({
      where: eq(plansTable.key, `school_${payment.plan}`),
      orderBy: [asc(plansTable.id)],
    });
    const days =
      payment.period_start && payment.period_end
        ? Math.round(
            (payment.period_end.getTime() - payment.period_start.getTime()) /
              86_400_000,
          )
        : 30;
    const settings = phpJsonDecode(school.settings ?? 'null') as {
      gstin?: unknown;
    } | null;
    const now = new Date();
    const [row] = await this.db
      .insert(invoicesTable)
      .values({
        number: await this.nextNumber(),
        user_id: null,
        school_id: school.id,
        payment_id: payment.id, // the unique key that makes this once
        plan_key: payment.plan,
        plan_name:
          plan?.name ??
          `${payment.plan.charAt(0).toUpperCase()}${payment.plan.slice(1)} plan`,
        cycle: manual
          ? `${days} days`
          : days === 30
            ? 'monthly'
            : `${days} days`,
        amount_paise: payment.amount_paise - payment.tax_paise,
        tax_rate_bps: payment.tax_rate_bps,
        tax_paise: payment.tax_paise,
        total_paise: payment.amount_paise,
        currency: payment.currency.toUpperCase(),
        status: 'pending',
        issued_at: now,
        billing_name: school.name,
        billing_email: school.email,
        billing_address:
          [school.address, school.city, school.state, school.country]
            .filter(Boolean)
            .join(', ') || null,
        billing_gstin:
          typeof settings?.gstin === 'string' && settings.gstin
            ? settings.gstin.slice(0, 50)
            : null,
        meta: manual ? phpJsonEncode({ manual: true }) : null,
        created_at: now,
        updated_at: now,
      })
      .onConflictDoNothing({ target: invoicesTable.payment_id })
      .returning();
    // Lost the race: the winner's invoice is the one.
    if (!row)
      return (
        (await this.db.query.invoices.findFirst({
          where: eq(invoicesTable.payment_id, payment.id),
        })) ?? null
      );
    return this.markPaid(row, payment.id);
  }

  /** Same as above, but a failure is logged and never reaches the payment. */
  async issueForSchoolPaymentSafe(payment: payments, manual = false) {
    try {
      return await this.issueForSchoolPayment(payment, manual);
    } catch (e) {
      this.logger.error(
        `Invoice for payment ${payment.id} failed: ${logSafe(e)}`,
      );
      return null;
    }
  }

  /**
   * not in legacy (2026-12-05): send the invoice again to every recipient
   * (Super Admin and Accounts): clears what was recorded as delivered.
   */
  async resend(invoice: invoices) {
    invoice = await this.save(invoice, {
      email_sent_at: null,
      whatsapp_sent_at: null,
      delivery_error: null,
      delivered_to: null,
    });
    await this.jobs.run(
      'invoice',
      { invoice: String(invoice.id) },
      { jobId: `invoice-${invoice.id}-${Date.now()}`, inline: 'await' },
    );
    return (
      (await this.db.query.invoices.findFirst({
        where: eq(invoicesTable.id, invoice.id),
      })) ?? invoice
    );
  }

  /**
   * Render the PDF and store it privately at the legacy path
   * (`invoices/<id>/<number>.pdf`). If that fails the invoice keeps no file,
   * like legacy without dompdf (which kept an HTML copy instead).
   */
  async generatePdf(invoice: invoices, strict = false) {
    const user = invoice.user_id
      ? ((await this.db.query.users.findFirst({
          where: eq(usersTable.id, invoice.user_id),
          columns: { name: true, email: true },
        })) ?? null)
      : null;
    const relPath = `invoices/${invoice.id}/${invoice.number}.pdf`;
    try {
      const pdf = await renderInvoicePdf(invoice, user);
      await this.storage.putPrivate(relPath, pdf, 'application/pdf');
    } catch (e) {
      if (strict) throw e;
      this.logger.error(
        `Invoice PDF failed for ${invoice.number}: ${String(e)}`,
      );
      return invoice;
    }
    return this.save(invoice, { pdf_path: relPath });
  }

  /** The payment confirmation email: amount, plan, period, payment id, invoice number and where to view it. */
  private async plainTextBody(invoice: invoices, name: string) {
    const rupees = (paise: bigint) => numberFormat(Number(paise) / 100, 2);
    const total = rupees(invoice.total_paise);
    const payment = invoice.payment_id
      ? await this.db.query.payments.findFirst({
          where: eq(paymentsTable.id, invoice.payment_id),
        })
      : null;
    const web = (process.env.WEB_URL ?? 'http://localhost:3000').replace(
      /\/$/,
      '',
    );
    const link = invoice.user_id
      ? `${web}/invoices/${invoice.id}/download`
      : `${web}/app/billing`;
    const period =
      payment?.period_start && payment.period_end
        ? `Period: ${mjY(payment.period_start)} – ${mjY(payment.period_end)}`
        : null;
    return [
      `Hi ${name},`,
      '',
      `Thanks for your payment! We received ₹${total} for ${invoice.plan_name} (${invoice.cycle}).`,
      // not in legacy (2026-12-06): the GST split, when the invoice has GST.
      ...(invoice.tax_paise > 0n
        ? [
            '',
            `Amount: ₹${rupees(invoice.amount_paise)}`,
            `GST (${numberFormat(invoice.tax_rate_bps / 100, 0)}%): ₹${rupees(invoice.tax_paise)}`,
            `Total: ₹${total}`,
          ]
        : []),
      '',
      `Invoice: ${invoice.number}`,
      ...(payment?.gateway_payment_id
        ? [`Payment ID: ${payment.gateway_payment_id}`]
        : []),
      ...(period ? [period] : []),
      `Issued: ${mjY(invoice.issued_at)}`,
      '',
      'The invoice is attached as a PDF.',
      `View or download it any time: ${link}`,
      '',
      '— The Bodhira team',
    ].join('\n');
  }

  /** not in legacy (2026-12-05): the PDF bytes, rendered now when the `invoice` job hasn't yet; null if there is none. */
  async pdfBytes(invoice: invoices) {
    if (!invoice.pdf_path && invoice.status === 'paid')
      invoice = await this.generatePdf(invoice);
    return invoice.pdf_path ? this.storage.getPrivate(invoice.pdf_path) : null;
  }

  /** `$invoice->forceFill($fields)->save()`: writes changed columns only. */
  private async save(invoice: invoices, fields: Partial<invoices>) {
    const changed = dirtyFields(invoice, fields);
    if (!Object.keys(changed).length) return invoice;
    const now = new Date();
    await this.db
      .update(invoicesTable)
      .set({ ...changed, updated_at: now })
      .where(eq(invoicesTable.id, invoice.id));
    return { ...invoice, ...changed, updated_at: now } as invoices;
  }
}
