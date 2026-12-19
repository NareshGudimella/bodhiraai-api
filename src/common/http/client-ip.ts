import { timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { derivedKey } from '../../config/app-secret';

/** Load-balancer and monitoring probes, which can't send the secret. */
const OPEN_PATHS = new Set(['/api/v1/ping', '/health']);

/**
 * not in legacy: the lesson-video upload stream (docs/video-hls-contract.md).
 * The browser PUTs to the API's own host (no Worker in between), so there is
 * no proxy secret; the signed `?t=` token authorises it. Any method, so the
 * CORS preflight gets through too.
 */
const UPLOAD_STREAM =
  /^\/api\/v1\/content\/lessons\/\d+\/video-upload\/stream$/;

/**
 * not in legacy (2026-12-06): the web app's signed-in pages (/app) call api.<domain> straight from
 * the browser, so a request whose Origin is one of CORS_ORIGINS passes without the secret (its
 * `req.ip` comes from X-Forwarded-For and TRUST_PROXY). A non-browser client can send any Origin,
 * so this lets anyone reach the API host directly; bearer auth and rate limits still apply.
 */
function corsOrigins() {
  return new Set(
    (process.env.CORS_ORIGINS ?? '')
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean),
  );
}

/**
 * Behind Cloudflare. The edge Worker and the web app's server send
 * PROXY_SECRET (derived from APP_SECRET, purpose `proxy`) in X-Proxy-Secret, plus the visitor's address in X-Client-IP
 * (they reach the API from addresses that can't be listed in TRUST_PROXY).
 * With APP_SECRET set:
 * - a request with the right secret gets `req.ip` from X-Client-IP;
 * - any other request is refused with 403, except the probes in OPEN_PATHS and the upload stream,
 *   so the origin can't be used around the Worker.
 * Without APP_SECRET (local development) nothing changes: `req.ip` comes
 * from X-Forwarded-For and TRUST_PROXY. Production refuses to start without
 * APP_SECRET (assertAppSecret in main.ts).
 */
export function clientIp() {
  const key = derivedKey('proxy');
  const secret = key ? Buffer.from(key) : null;
  const origins = corsOrigins();
  return (req: Request, res: Response, next: NextFunction) => {
    if (!secret) return next();
    const given = req.headers['x-proxy-secret'];
    const valid =
      typeof given === 'string' &&
      given.length === secret.length &&
      timingSafeEqual(Buffer.from(given), secret);
    if (!valid) {
      const origin = req.headers.origin;
      if (
        OPEN_PATHS.has(req.path) ||
        UPLOAD_STREAM.test(req.path) ||
        (typeof origin === 'string' && origins.has(origin))
      )
        return next();
      res.status(403).json({ success: false, message: 'Forbidden.' });
      return;
    }
    // security: not in legacy: lets /health tell the Worker/web server from the public.
    (req as Request & { proxyAuthenticated?: boolean }).proxyAuthenticated =
      true;
    const ip = req.headers['x-client-ip'];
    if (typeof ip === 'string' && ip !== '') {
      Object.defineProperty(req, 'ip', { value: ip, configurable: true });
    }
    next();
  };
}
