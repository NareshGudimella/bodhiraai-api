import { RequestMethod } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { raw } from 'express';
import helmet from 'helmet';
import { filesHandler } from './storage/files.handler';
import { StorageService } from './storage/storage.service';
import { ApiExceptionFilter } from './common/filters/api-exception.filter';
import { apiValidationPipe } from './common/http/validation';
import { clientIp } from './common/http/client-ip';

/** HTTP setup shared by main.ts and the e2e tests. */
export function configureApp(app: NestExpressApplication) {
  // The web app's server calls the API on behalf of visitors and forwards
  // their address in X-Forwarded-For; only these proxies are believed.
  // 2026-12-06: browsers call the API host directly (client-ip.ts), through the load balancer, which
  // has a private VPC address: trust it too, so `req.ip` is the visitor, not the load balancer.
  app.set('trust proxy', trustProxy(process.env.TRUST_PROXY));
  // Behind Cloudflare: X-Client-IP with the shared secret (client-ip.ts).
  app.use(clientIp());

  // Same URL space as the legacy Laravel API: /api/v1/*. Gateway webhooks keep
  // their legacy web URLs (/webhooks/*) and get the raw body for the HMAC.
  app.setGlobalPrefix('api/v1', {
    exclude: [
      { path: 'webhooks/razorpay', method: RequestMethod.POST },
      { path: 'webhooks/stripe', method: RequestMethod.POST },
      // Load-balancer probe, at the legacy web URL.
      { path: 'health', method: RequestMethod.GET },
    ],
  });
  app.use('/webhooks', raw({ type: () => true, limit: '1mb' }));
  // security: not in legacy: JSON and form bodies up to 1 MB (express' default of 100 KB would cut
  // a 100,000-character lesson or post body); uploads are capped per route (uploadOptions).
  app.useBodyParser('json', { limit: '1mb' });
  app.useBodyParser('urlencoded', { limit: '1mb', extended: true });
  // Signed private files (/files/*) are embedded by the web app on another origin.
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
  // security: not in legacy. Private files behind signed links (file-url.ts), from the private
  // bucket (R2 or S3). In production the edge Worker serves them straight from R2 when it has the
  // bucket bound, and forwards /files/* here otherwise (AWS S3; 2026-11-30).
  app.use('/files', filesHandler(app.get(StorageService)));
  app.enableCors({
    origin: (process.env.CORS_ORIGINS ?? '').split(',').filter(Boolean),
    credentials: true,
  });

  // BIGINT ids come back as bigint; serialise them as JSON numbers like Laravel does.
  app.set('json replacer', (_key: string, value: unknown) =>
    typeof value === 'bigint' ? Number(value) : value,
  );

  app.useGlobalPipes(apiValidationPipe);
  app.useGlobalFilters(
    new ApiExceptionFilter(process.env.NODE_ENV !== 'production'),
  );
  return app;
}

/** TRUST_PROXY (default `loopback`) plus the private ranges (`uniquelocal`); a hop count or `true` is kept as is. */
export function trustProxy(value = 'loopback'): string | number | boolean {
  if (value === 'true') return true;
  if (/^\d+$/.test(value)) return Number(value);
  const list = value
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
  return [...new Set([...list, 'uniquelocal'])].join(', ');
}
