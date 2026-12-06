import { Injectable } from '@nestjs/common';
import { IntegrationSettingsService } from './integration-settings.service';
import { isConfigured, type WhatsappConfig } from './integrations';

export const DEFAULT_CM_API_BASE = 'https://gw.messaging.cm.com';

/** CM_API_BASE: test-only knob (a local stub); never set in production. */
const apiBase = () =>
  (process.env.CM_API_BASE || DEFAULT_CM_API_BASE).replace(/\/+$/, '');

/** CM.com wants `00` + country code + number, digits only; 10 digits are Indian. */
export function cmNumber(phone: string): string {
  const digits = phone.replace(/\D/g, '').replace(/^00/, '');
  return `00${digits.length === 10 ? `91${digits}` : digits}`;
}

/** One message in CM.com's send-message envelope. */
type Content =
  { text: string } | { template: { whatsapp: Record<string, unknown> } };

/**
 * not in legacy (2026-12-05): WhatsApp through CM.com Business Messaging
 * (POST /v1.0/message, docs.cm.com/messaging/whatsapp). Settings: Integrations →
 * WhatsApp (product token, template namespace, sender, enabled). Text messages
 * only reach a user who wrote in the last 24 hours; otherwise use a template.
 */
@Injectable()
export class CmWhatsappClient {
  constructor(private readonly settings: IntegrationSettingsService) {}

  /** The settings when WhatsApp is enabled and complete, else null. */
  async active(): Promise<WhatsappConfig | null> {
    const cfg = await this.settings.get('whatsapp');
    return isConfigured('whatsapp', cfg) ? cfg : null;
  }

  /**
   * An approved template with its body parameters, in order. `buttonParams`
   * (not in legacy, 2026-12-06): one text per URL button, for authentication templates.
   */
  sendTemplate(
    cfg: WhatsappConfig,
    phone: string,
    name: string,
    params: string[] = [],
    language = cfg.language || 'en',
    buttonParams: string[] = [],
  ) {
    return this.send(cfg, phone, name, {
      template: {
        whatsapp: {
          namespace: cfg.namespace,
          element_name: name,
          language: { policy: 'deterministic', code: language },
          components: [
            ...(params.length
              ? [
                  {
                    type: 'body',
                    parameters: params.map((text) => ({ type: 'text', text })),
                  },
                ]
              : []),
            ...buttonParams.map((text, index) => ({
              type: 'button',
              sub_type: 'url',
              index,
              parameters: [{ type: 'text', text }],
            })),
          ],
        },
      },
    });
  }

  /** Free text: only delivered inside the 24-hour customer service window. */
  sendText(cfg: WhatsappConfig, phone: string, text: string) {
    return this.send(cfg, phone, text, { text });
  }

  /** Throws on any failure (the token is never in the message); resolves with CM.com's reference. */
  private async send(
    cfg: WhatsappConfig,
    phone: string,
    fallback: string,
    content: Content,
  ): Promise<string | null> {
    const token = cfg.api_key ?? '';
    // CM.com rejects a message without `from` (HTTP 400 "No from field was found").
    if (!cfg.sender)
      throw new Error(
        'WhatsApp: set the WhatsApp Business number in Integrations → WhatsApp.',
      );
    const msg = {
      from: cmNumber(cfg.sender),
      to: [{ number: cmNumber(phone) }],
      body: { type: 'auto', content: fallback },
      allowedChannels: ['WhatsApp'],
      richContent: { conversation: [content] },
    };
    const res = await fetch(`${apiBase()}/v1.0/message`, {
      method: 'POST',
      headers: {
        'X-CM-PRODUCTTOKEN': token,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      // CM.com's examples also carry the token in the body; the reference uses the header. Both are sent.
      body: JSON.stringify({
        messages: { authentication: { productToken: token }, msg: [msg] },
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const json = (await res.json().catch(() => null)) as {
      details?: string;
      errorCode?: number;
      messages?: {
        status?: string;
        reference?: string | null;
        messageDetails?: string | null;
      }[];
    } | null;
    const first = json?.messages?.[0];
    if (!res.ok || json?.errorCode !== 0 || first?.status !== 'Accepted')
      throw new Error(
        `CM.com: HTTP ${res.status} ${first?.messageDetails ?? json?.details ?? ''}`.trim(),
      );
    return first.reference ?? null;
  }
}
