import {
  ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  Inject,
  Injectable,
  Logger,
} from '@nestjs/common';
import { ThrottlerException } from '@nestjs/throttler';
import { and, eq, lt, sql } from 'drizzle-orm';
import type { Request, Response } from 'express';
import type { ClientInfo } from '../common/decorators/client.decorator';
import { fail } from '../common/http/api-response';
import { normalizePhone } from '../common/http/rules';
import { DB, type Db } from '../db/db';
import { asc } from '../db/helpers';
import { login_events, users } from '../db/schema';
import { logSafe } from '../jobs/jobs.service';
import { detectField } from './auth.service';
import { isWebDevice } from './token.service';

// not in legacy (2026-12-05): the Login activity dashboard's data (login_events, kept 180 days).
export type LoginMethod =
  'password' | 'otp' | 'invite' | 'handoff' | 'school_page';

export interface LoginEvent {
  event?: string; // default 'login'
  method?: LoginMethod;
  result: string;
  userId?: bigint | null;
  /** What was typed; stored (masked) only when no account matches. */
  identifier?: string | null;
  /** The login `device` field. */
  device?: string | null;
  reason?: string | null;
  sessionId?: bigint | null;
}

/** `ab***@example.com`, `***210`, `ab***`: enough to recognise, not to read. */
export function maskIdentifier(raw: string): string {
  const v = raw.trim();
  const kind = detectField(v);
  if (kind === 'email') return v.replace(/^(.{1,2}).*(@.*)$/, '$1***$2');
  if (kind === 'phone') return `***${v.replace(/\D/g, '').slice(-3)}`;
  return `${v.slice(0, 2)}***`;
}

/** A tiny "Chrome on macOS" summary of a user agent (no dependency). */
export function deviceSummary(ua: string, mobileApp = false): string | null {
  if (!ua) return null;
  const os = /Android|okhttp/i.test(ua)
    ? 'Android'
    : /iPhone|iPad|iPod|CFNetwork|iOS/i.test(ua)
      ? 'iOS'
      : /Windows/i.test(ua)
        ? 'Windows'
        : /Mac OS X|Macintosh|Darwin/i.test(ua)
          ? 'macOS'
          : /CrOS/i.test(ua)
            ? 'ChromeOS'
            : /Linux/i.test(ua)
              ? 'Linux'
              : null;
  if (mobileApp || /okhttp|CFNetwork|Bodhira/i.test(ua))
    return `Bodhira app${os ? ` on ${os}` : ''}`;
  const browser = /Edg(e|A|iOS)?\//.test(ua)
    ? 'Edge'
    : /OPR\/|Opera/.test(ua)
      ? 'Opera'
      : /Firefox|FxiOS/.test(ua)
        ? 'Firefox'
        : /Chrome|CriOS/.test(ua)
          ? 'Chrome'
          : /Safari/.test(ua)
            ? 'Safari'
            : /curl|node|axios|python|supertest|superagent/i.test(ua)
              ? 'API client'
              : null;
  if (!browser) return os;
  return os ? `${browser} on ${os}` : browser;
}

const appOf = (method: LoginMethod | undefined, device?: string | null) =>
  method === 'handoff' || (device && isWebDevice(device))
    ? 'web'
    : device && device !== 'api'
      ? 'mobile'
      : null;

/** The `code` of an ApiException's body. */
const codeOf = (e: HttpException): string | null => {
  const body = e.getResponse() as { code?: unknown };
  return typeof body === 'object' && typeof body?.code === 'string'
    ? body.code
    : null;
};

@Injectable()
export class LoginAudit {
  private readonly logger = new Logger('LoginAudit');

  constructor(@Inject(DB) private readonly db: Db) {}

  /** Writes one row; a failure is logged and never reaches the caller. */
  async record(e: LoginEvent, client: ClientInfo) {
    try {
      let user = e.userId
        ? await this.db.query.users.findFirst({
            where: eq(users.id, e.userId),
            columns: { id: true, role: true, school_id: true },
          })
        : undefined;
      const typed = e.identifier?.trim();
      if (!user && typed) {
        const field = detectField(typed);
        user = await this.db.query.users.findFirst({
          where: eq(
            users[field],
            field === 'phone' ? normalizePhone(typed) : typed,
          ),
          columns: { id: true, role: true, school_id: true },
          orderBy: [asc(users.id)],
        });
      }
      const ua = client.userAgent.slice(0, 500);
      const app = appOf(e.method, e.device);
      await this.db.insert(login_events).values({
        user_id: user?.id ?? null,
        identifier: !user && typed ? maskIdentifier(typed) : null,
        role: user?.role ?? null,
        school_id: user?.school_id ?? null,
        event: e.event ?? 'login',
        method: e.method ?? null,
        app,
        result: e.result,
        reason: e.reason?.slice(0, 120) ?? null,
        ip: client.ip,
        user_agent: ua || null,
        device: deviceSummary(ua, app === 'mobile'),
        session_id: e.sessionId ?? null,
        created_at: new Date(),
      });
    } catch (err) {
      this.logger.warn(`login event not recorded: ${logSafe(err)}`);
    }
  }

  /**
   * Runs a sign-in handler and records its outcome. The 429 is left to
   * `LoginRateLimitAudit` (the route's guard throws before any handler runs).
   */
  async attempt<T extends { user?: { id: bigint | number } }>(
    method: LoginMethod,
    client: ClientInfo,
    who: { identifier?: string | null; device?: string | null },
    run: () => Promise<T>,
  ): Promise<T> {
    try {
      const out = await run();
      const refresh = (out as { refresh_token?: unknown }).refresh_token;
      const sid =
        typeof refresh === 'string' ? /^(\d{1,19})\./.exec(refresh)?.[1] : null;
      await this.record(
        {
          method,
          result: 'success',
          userId: out.user?.id ? BigInt(out.user.id) : null,
          ...who,
          sessionId: sid ? BigInt(sid) : null,
        },
        client,
      );
      return out;
    } catch (err) {
      if (err instanceof ThrottlerException || !(err instanceof HttpException))
        throw err;
      const code = codeOf(err);
      const result =
        code === 'account_inactive'
          ? 'inactive'
          : code === 'account_invited'
            ? 'invited'
            : code === 'otp_invalid' || code === 'otp_expired'
              ? code
              : err.getStatus() === 422 || err.getStatus() === 403
                ? 'failed'
                : null;
      if (result)
        await this.record(
          {
            method,
            result,
            ...who,
            reason: result === 'failed' ? (code ?? 'invalid') : null,
          },
          client,
        );
      throw err;
    }
  }

  /** Sign-out and session events (the user is known from the token). */
  signedOut(event: string, userId: bigint, client: ClientInfo, sid?: bigint) {
    return this.record(
      { event, result: 'success', userId, sessionId: sid ?? null },
      client,
    );
  }

  /** Retention: events older than 180 days (the worker's hourly cleanup). */
  async purge() {
    const gone = await this.db
      .delete(login_events)
      .where(and(lt(login_events.created_at, sql`now() - interval '180 days'`)))
      .returning({ id: login_events.id });
    return gone.length;
  }
}

const ROUTES: Record<string, LoginMethod> = {
  '/api/v1/auth/login': 'password',
  '/api/v1/auth/otp/verify': 'otp',
  '/api/v1/auth/invite/accept': 'invite',
  '/api/v1/auth/web-handoff/redeem': 'handoff',
};

/**
 * Records a 429 on a sign-in route (from the route's limit or the extra limiter) and answers it
 * as the global filter does. Other 429s on the controller (refresh, forgot-password) pass through unrecorded.
 */
@Catch(ThrottlerException)
export class LoginRateLimitAudit implements ExceptionFilter {
  constructor(private readonly audit: LoginAudit) {}

  async catch(_: ThrottlerException, host: ArgumentsHost) {
    const http = host.switchToHttp();
    const req = http.getRequest<Request>();
    const method = ROUTES[req.path.replace(/\/$/, '')];
    if (method) {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const raw = method === 'otp' ? body.phone : body.identifier;
      const device = typeof body.device === 'string' ? body.device : null;
      await this.audit.record(
        {
          method:
            method === 'password' && typeof body.school === 'string'
              ? 'school_page'
              : method,
          result: 'rate_limited',
          identifier: typeof raw === 'string' ? raw.slice(0, 190) : null,
          device,
        },
        {
          ip: req.ip?.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, '') ?? null,
          userAgent: req.headers['user-agent'] ?? '',
          referer: null,
        },
      );
    }
    http.getResponse<Response>().status(429).json(fail('Too Many Attempts.'));
  }
}
