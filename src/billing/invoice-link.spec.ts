import {
  INVOICE_LINK_TTL,
  signInvoiceLink,
  verifyInvoiceLink,
} from './invoice-link';

const parts = (url: string) => {
  const u = new URL(url);
  return {
    id: u.pathname.split('/')[4],
    exp: u.searchParams.get('exp'),
    sig: u.searchParams.get('sig'),
  };
};

describe('invoice links', () => {
  const now = Date.now();
  const link = parts(signInvoiceLink('abc123', now));

  it('verifies, then expires', () => {
    expect(verifyInvoiceLink('abc123', link.exp, link.sig, now)).toBe(true);
    const late = now + (INVOICE_LINK_TTL + 5) * 1000;
    expect(verifyInvoiceLink('abc123', link.exp, link.sig, late)).toBe(false);
  });

  it('is bound to the invoice and the expiry, and rejects junk', () => {
    expect(verifyInvoiceLink('abc124', link.exp, link.sig, now)).toBe(false);
    expect(
      verifyInvoiceLink('abc123', String(Number(link.exp) + 1), link.sig, now),
    ).toBe(false);
    expect(verifyInvoiceLink('abc123', link.exp, 'x'.repeat(43), now)).toBe(
      false,
    );
    expect(verifyInvoiceLink('abc123', undefined, undefined, now)).toBe(false);
  });

  it('refuses an expiry further ahead than the lifetime', () => {
    const far = parts(signInvoiceLink('abc123', now, INVOICE_LINK_TTL * 3));
    expect(verifyInvoiceLink('abc123', far.exp, far.sig, now)).toBe(false);
  });
});
