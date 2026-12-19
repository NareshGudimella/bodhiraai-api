/**
 * not in legacy (2026-12-19): the designed (HTML) version of an email. Tables and inline
 * styles only, as mail apps drop stylesheets; no images, as most apps block them. Every
 * value is escaped. The plain-text version is always sent with it.
 */
export interface EmailDesign {
  /** Shown in the inbox list after the subject. */
  preview: string;
  heading: string;
  paragraphs: string[];
  /** Label and value rows, in a box (sign-in details, an institution's details). */
  box?: { title: string; rows: [label: string, value: string][] };
  button?: { label: string; url: string };
  /** A highlighted note under the button. */
  note?: string;
  /** Small print: support contact. */
  footer?: string[];
}

export const escapeHtml = (s: string) =>
  s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const FONT = "font-family:'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const INK = '#2A0E13';
const GOLD = '#C49560';
const CREAM = '#FDF4E8';

export function renderEmail(d: EmailDesign): string {
  const e = escapeHtml;
  const p = (s: string) =>
    `<p style="margin:0 0 16px;${FONT};font-size:16px;line-height:24px;color:#4A3A3D">${e(s)}</p>`;
  const row = ([label, value]: [string, string]) =>
    `<tr><td style="padding:10px 20px;border-top:1px solid #F0E0CB">
<div style="${FONT};font-size:13px;line-height:18px;color:#75605F">${e(label)}</div>
<div style="${FONT};font-size:16px;line-height:24px;font-weight:600;color:${INK};word-break:break-word">${e(value)}</div></td></tr>`;
  const box = d.box
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:8px 0 24px;background:${CREAM};border:1px solid #F0E0CB;border-radius:10px">
<tr><td style="padding:14px 20px 10px;${FONT};font-size:15px;font-weight:700;color:${INK}">${e(d.box.title)}</td></tr>
${d.box.rows.map(row).join('\n')}
</table>`
    : '';
  const button = d.button
    ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 24px"><tr><td style="background:${INK};border-radius:8px">
<a href="${e(d.button.url)}" style="display:inline-block;padding:14px 28px;${FONT};font-size:16px;font-weight:600;color:#FFFFFF;text-decoration:none">${e(d.button.label)}</a></td></tr></table>
<p style="margin:0 0 20px;${FONT};font-size:13px;line-height:20px;color:#75605F">If the button doesn't work, open this link: <a href="${e(d.button.url)}" style="color:#7A5221;word-break:break-all">${e(d.button.url)}</a></p>`
    : '';
  const note = d.note
    ? `<p style="margin:0 0 8px;padding:12px 16px;background:#FFF8E6;border:1px solid #F2DFAE;border-radius:8px;${FONT};font-size:14px;line-height:21px;color:#5C4310">${e(d.note)}</p>`
    : '';
  const footer = (d.footer ?? [])
    .map((s) => `<div style="margin:0 0 6px">${e(s)}</div>`)
    .join('');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${e(d.heading)}</title></head>
<body style="margin:0;padding:0;background:#F6F1EA">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${e(d.preview)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F6F1EA"><tr><td align="center" style="padding:28px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#FFFFFF;border-radius:14px;overflow:hidden">
<tr><td style="background:${INK};padding:22px 32px;${FONT};font-size:22px;font-weight:700;color:#FFFFFF">Bodhira<span style="color:${GOLD}">.ai</span></td></tr>
<tr><td style="padding:32px 32px 24px">
<h1 style="margin:0 0 18px;${FONT};font-size:24px;line-height:31px;font-weight:700;color:${INK}">${e(d.heading)}</h1>
${d.paragraphs.map(p).join('\n')}
${box}${button}${note}
</td></tr>
<tr><td style="padding:18px 32px 24px;border-top:1px solid #EFE7DD;${FONT};font-size:13px;line-height:20px;color:#75605F">${footer}<div>Team Bodhira.ai</div></td></tr>
</table></td></tr></table></body></html>`;
}
