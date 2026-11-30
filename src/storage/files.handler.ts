import { HttpException } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { extname } from 'node:path';
import { decodeKey, verifyFileSignature } from './file-url';
import type { StorageService } from './storage.service';

/** Content types by extension, as the edge Worker answers in production. */
const TYPES: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  pdf: 'application/pdf',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  ts: 'video/mp2t',
  m3u8: 'application/vnd.apple.mpegurl',
  txt: 'text/plain; charset=utf-8',
  zip: 'application/zip',
  doc: 'application/msword',
  xls: 'application/vnd.ms-excel',
  ppt: 'application/vnd.ms-powerpoint',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

const INVALID = { message: 'Link expired or invalid.' };

/**
 * One `Range: bytes=…` spec against `size`: {start, end}, 'unsatisfiable'
 * (416), or null to ignore the header and send the whole file (malformed or
 * several ranges, as Symfony's BinaryFileResponse does for legacy /media).
 */
export function parseRange(
  header: string | undefined,
  size: number,
): { start: number; end: number } | 'unsatisfiable' | null {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  let start: number;
  let end: number;
  if (m[1] === '') {
    const suffix = Number(m[2]);
    if (suffix === 0) return 'unsatisfiable';
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
    if (m[2] !== '' && Number(m[2]) < start) return null;
  }
  if (start >= size || size === 0) return 'unsatisfiable';
  return { start, end };
}

/**
 * security: not in legacy. `GET|HEAD /files/<key>?exp&sig` outside production
 * (production serves the same route from the edge Worker): streams the object
 * from the private bucket. 403 for a missing/wrong/expired signature or a
 * forbidden key (invoices, `..`, …), 404 when the object is missing, byte
 * ranges (206/416) for video seeking. Mounted outside the /api/v1 prefix.
 */
export function filesHandler(storage: StorageService) {
  return async (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    try {
      // req.path is still percent-encoded; it is relative to the mount point.
      const key = decodeKey(req.path.replace(/^\//, ''));
      const check =
        key === null
          ? ({ ok: false } as const)
          : verifyFileSignature(key, req.query.exp, req.query.sig);
      res.setHeader('Referrer-Policy', 'no-referrer');
      // The web app (another origin locally) embeds PDFs in a frame; in
      // production the Worker serves these on the site's own origin.
      res.removeHeader('X-Frame-Options');
      res.removeHeader('Content-Security-Policy');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (!check.ok || key === null) {
        res.setHeader('Cache-Control', 'no-store');
        res.status(403).json(INVALID);
        return;
      }
      const info = await storage.headPrivate(key);
      if (!info) {
        res.setHeader('Cache-Control', 'no-store');
        res.status(404).json({ message: 'Not found.' });
        return;
      }
      const ttl = Math.min(
        Math.max(0, check.exp - Math.floor(Date.now() / 1000)),
        3600,
      );
      const size = info.ContentLength ?? 0;
      res.setHeader(
        'Content-Type',
        TYPES[extname(key).slice(1).toLowerCase()] ??
          'application/octet-stream',
      );
      res.setHeader('Content-Disposition', 'inline');
      // As the Worker's hardenFile(): anything but a PDF or media file gets an empty, sandboxed
      // policy, so a stray HTML/SVG upload can't act as the site. security: not in legacy
      const type = String(res.getHeader('Content-Type'));
      if (!/^(application\/pdf|video\/|audio\/)/.test(type))
        res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      res.setHeader('Cache-Control', `private, max-age=${ttl}`);
      res.setHeader('Accept-Ranges', 'bytes');
      if (info.LastModified)
        res.setHeader('Last-Modified', info.LastModified.toUTCString());

      const range = parseRange(req.headers.range, size);
      if (range === 'unsatisfiable') {
        res.setHeader('Content-Range', `bytes */${size}`);
        res.status(416).end();
        return;
      }
      const { start, end } = range ?? { start: 0, end: size - 1 };
      if (range) {
        res.status(206);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
      } else {
        res.status(200);
      }
      res.setHeader('Content-Length', String(size === 0 ? 0 : end - start + 1));
      if (req.method === 'HEAD' || size === 0) {
        res.end();
        return;
      }
      const stream = (await storage.openPrivate(key, { start, end }))?.body;
      if (!stream) return void res.end();
      stream.on('error', (e) => (res.headersSent ? res.destroy(e) : next(e)));
      stream.pipe(res);
    } catch (e) {
      // ApiException (503 while storage isn't configured): its legacy envelope.
      if (e instanceof HttpException && !res.headersSent)
        return void res.status(e.getStatus()).json(e.getResponse());
      next(e);
    }
  };
}
