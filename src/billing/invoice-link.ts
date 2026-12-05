import { createHmac, timingSafeEqual } from 'node:crypto';
import { fileUrlSecret } from '../storage/file-url';
import { apiOrigin } from '../video/direct-upload';

/**
 * not in legacy (2026-12-05): a signed, time-limited public download link for
 * an invoice PDF (sent by WhatsApp, where the recipient may not be signed in).
 * The file-link signing refuses `invoices/*` keys on purpose (private files
 * are served only with an ownership check), so this is a separate token:
 * sig = base64url(HMAC-SHA256(<file-urls key>, "invoice-pdf\n<public_id>\n<exp>")).
 * The message has a newline, which no file key can contain, so a file-link
 * signature can never be replayed here (or the other way round). The id is the
 * invoice's random `public_id`, not its sequential number.
 */
export const INVOICE_LINK_TTL = 7 * 86_400;

const mac = (publicId: string, exp: number) =>
  createHmac('sha256', fileUrlSecret())
    .update(`invoice-pdf\n${publicId}\n${exp}`)
    .digest('base64url');

export function signInvoiceLink(
  publicId: string,
  now = Date.now(),
  ttl = INVOICE_LINK_TTL,
) {
  const exp = Math.floor(now / 1000) + ttl;
  return `${apiOrigin()}/api/v1/public/invoices/${publicId}/pdf?exp=${exp}&sig=${mac(publicId, exp)}`;
}

export function verifyInvoiceLink(
  publicId: string,
  exp: unknown,
  sig: unknown,
  now = Date.now(),
) {
  if (typeof exp !== 'string' || typeof sig !== 'string') return false;
  if (!/^\d{1,12}$/.test(exp) || !/^[A-Za-z0-9_-]{43}$/.test(sig)) return false;
  const at = Number(exp);
  const sec = Math.floor(now / 1000);
  if (at < sec || at > sec + INVOICE_LINK_TTL) return false;
  const want = Buffer.from(mac(publicId, at));
  const got = Buffer.from(sig);
  return got.length === want.length && timingSafeEqual(got, want);
}
