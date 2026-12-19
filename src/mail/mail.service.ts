import { Injectable, Logger } from '@nestjs/common';
import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
import { createTransport, type Transporter } from 'nodemailer';
import { productionMailProblem, type MailConfig } from './mail-config';
import { MailSettingsService } from './mail-settings.service';

export interface MailMessage {
  to: { address: string; name?: string | null };
  subject: string;
  text: string;
  /** not in legacy (2026-12-19): the designed version; `text` is always sent with it. */
  html?: string;
  attachments?: { filename: string; content: Buffer; contentType: string }[];
}

/** A send that was refused or failed; the message is safe to show a super admin. */
export class MailNotConfigured extends Error {}

/** Error text for display: no credentials, one line, bounded. */
export function sanitizeMailError(e: unknown, cfg?: MailConfig): string {
  let text = e instanceof Error ? e.message : String(e);
  // not in legacy (2026-12-06): plain messages for the common SES failures.
  const name = e instanceof Error ? e.name : '';
  if (name === 'MessageRejected' || /not verified/i.test(text)) {
    return 'SES rejected the message: verify the From address/domain in SES (and, while the SES account is in the sandbox, the recipient too).';
  }
  if (
    [
      'UnrecognizedClientException',
      'InvalidSignatureException',
      'InvalidClientTokenId',
      'SignatureDoesNotMatch',
      'AccessDeniedException',
    ].includes(name)
  ) {
    return 'SES rejected the credentials.';
  }
  for (const secret of [
    cfg?.password,
    cfg?.username,
    cfg?.accessKeyId,
    cfg?.secretAccessKey,
  ]) {
    if (secret && secret.length >= 3) text = text.split(secret).join('***');
  }
  text = text.replace(/\s+/g, ' ').trim();
  return text.length > 300 ? `${text.slice(0, 300)}…` : text || 'Unknown error';
}

/**
 * Laravel's mailers. The settings come from the super admin panel
 * (`mail_settings`, via `MailSettingsService`; `log` when no row exists):
 *  - `log` (Laravel's default): the message is written to the log, nothing is sent.
 *  - `smtp`: nodemailer with the host, port, encryption (`tls` STARTTLS, `ssl`
 *    implicit TLS, or none), username and password.
 *  - `ses` (not in legacy, 2026-12-06): Amazon SES through nodemailer's SES
 *    transport (raw MIME, so attachments work); keys from the panel, else the
 *    AWS default credential chain (an instance role).
 *  - `array`: kept in memory (`sent`), for unit tests (never stored).
 * Send failures throw, as in Laravel.
 */
@Injectable()
export class MailService {
  private readonly logger = new Logger('Mail');
  private transport: { key: string; transporter: Transporter } | null = null;
  private sesTransport: { key: string; transporter: Transporter } | null = null;
  readonly sent: MailMessage[] = [];

  constructor(private readonly settings: MailSettingsService) {}

  private smtp(cfg: MailConfig): Transporter {
    const key = JSON.stringify([
      cfg.host,
      cfg.port,
      cfg.encryption,
      cfg.username,
      cfg.password,
    ]);
    if (this.transport?.key !== key) {
      this.transport?.transporter.close();
      this.transport = {
        key,
        transporter: createTransport({
          host: cfg.host ?? '127.0.0.1',
          port: cfg.port,
          secure: cfg.encryption === 'ssl',
          requireTLS: cfg.encryption === 'tls',
          auth: cfg.username
            ? { user: cfg.username, pass: cfg.password ?? '' }
            : undefined,
        }),
      };
    }
    return this.transport.transporter;
  }

  /** The cached SES transport; rebuilt when the settings change. */
  sesTransporter(cfg: MailConfig): Transporter {
    const key = JSON.stringify([
      cfg.region,
      cfg.accessKeyId,
      cfg.secretAccessKey,
    ]);
    if (this.sesTransport?.key !== key) {
      this.sesTransport?.transporter.close();
      const sesClient = new SESv2Client({
        region: cfg.region ?? undefined,
        credentials:
          cfg.accessKeyId && cfg.secretAccessKey
            ? {
                accessKeyId: cfg.accessKeyId,
                secretAccessKey: cfg.secretAccessKey,
              }
            : undefined, // the default credential chain
      });
      this.sesTransport = {
        key,
        transporter: createTransport({
          SES: { sesClient, SendEmailCommand },
        }),
      };
    }
    return this.sesTransport.transporter;
  }

  async send(message: MailMessage): Promise<void> {
    const cfg = await this.settings.effective();

    // security: not in legacy. In production only a complete `smtp` configuration
    // sends: `log` would write password-reset links (account takeover material)
    // to the log and `array` keeps them in memory. Nothing of the message is logged.
    const problem = productionMailProblem(cfg);
    if (problem) {
      this.logger.error(
        `Outgoing mail is not configured (${problem}): a message was not sent. Set it in the super admin panel (Integrations → Email).`,
      );
      throw new MailNotConfigured(
        'Outgoing mail is not configured. Ask a super admin to set it up under Integrations.',
      );
    }

    if (cfg.mailer === 'array') {
      this.sent.push(message);
      return;
    }
    if (cfg.mailer === 'log') {
      const files = (message.attachments ?? []).map((a) => a.filename);
      this.logger.log(
        `To: ${message.to.address} · Subject: ${message.subject}` +
          (files.length ? ` · Attachments: ${files.join(', ')}` : '') +
          `\n${message.text}`,
      );
      return;
    }
    if (cfg.mailer !== 'smtp' && cfg.mailer !== 'ses') {
      throw new Error(`Mailer [${cfg.mailer}] is not defined.`);
    }

    const transporter =
      cfg.mailer === 'ses' ? this.sesTransporter(cfg) : this.smtp(cfg);
    await transporter.sendMail({
      ...(cfg.mailer === 'ses' && cfg.configSet
        ? { ses: { ConfigurationSetName: cfg.configSet } }
        : {}),
      from: { address: cfg.fromAddress, name: cfg.fromName },
      to: message.to.name
        ? { address: message.to.address, name: message.to.name }
        : message.to.address,
      subject: message.subject,
      text: message.text,
      html: message.html,
      attachments: message.attachments,
    });
  }

  /** not in legacy: the super admin's "Send test email". Never throws; the error is sanitised. */
  async sendTest(
    to: string,
  ): Promise<{ sent: true } | { sent: false; error: string }> {
    const cfg = await this.settings.effective();
    try {
      await this.send({
        to: { address: to },
        subject: 'Bodhira test email',
        text: 'This is a test message from the Bodhira mail settings page. If you can read it, outgoing mail works.',
      });
      return { sent: true };
    } catch (e) {
      const error = sanitizeMailError(e, cfg);
      this.logger.warn(`Test email failed: ${error}`);
      return { sent: false, error };
    }
  }
}
