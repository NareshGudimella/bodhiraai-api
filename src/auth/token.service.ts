import { Inject, Injectable } from '@nestjs/common';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { and, eq, isNull, ne, sql } from 'drizzle-orm';
import { phpJsonEncode } from '../common/http/laravel';
import { DB, type Db } from '../db/db';
import {
  personal_access_tokens,
  users as usersTable,
  video_sessions,
} from '../db/schema';
import type { users } from '../db/types';
import { abilitiesFor } from '../common/roles';
import { decryptSecret, encryptSecret } from '../mail/mail-crypto';
import { ACCESS_TTL_S, looksLikeJwt, signAccess, verifyAccess } from './jwt';

/** Laravel morph class stored in personal_access_tokens.tokenable_type. */
const USER_MORPH = 'App\\Models\\User';

const DAY_MS = 86_400_000;
/** security: not in legacy. Mobile tokens die after this long unused (sliding, from last_used_at)... */
export const MOBILE_IDLE_TTL_MS = 90 * DAY_MS;
/** ...and this long after issue whatever the activity. */
export const MOBILE_ABSOLUTE_TTL_MS = 365 * DAY_MS;

/**
 * not in legacy (2026-11-29): access/refresh sessions. A refresh token lives this long
 * unused (sliding: each refresh extends it), up to the absolute limit from sign-in.
 */
export const WEB_SESSION_IDLE_MS = 30 * DAY_MS;
export const WEB_SESSION_MAX_MS = 90 * DAY_MS;
/** Parallel refreshes with the token just replaced get the same new one (tabs, parallel requests). */
export const REFRESH_GRACE_MS = 20_000;
export const REFRESH_KIND = 'refresh';
const REFRESH_RE = /^(\d{1,19})\.([A-Za-z0-9_-]{43})$/;

/** What a sign-in returns to a client that asked for access/refresh tokens. */
export interface SessionTokens {
  token_type: 'Bearer';
  access_token: string;
  /** Seconds until the access token expires. */
  expires_in: number;
  /** Opaque; exchange it at POST /auth/refresh. */
  refresh_token: string;
}

/** Token names (the login `device`) issued to the Next.js web app. */
const WEB_DEVICES = new Set(['web', 'web-handoff']);
export const isWebDevice = (name: string) => WEB_DEVICES.has(name);

const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');
/** Constant-time comparison of two hex hashes. */
const same = (a: string, b: string) =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/**
 * Sign-in sessions (2026-11-29; the long-lived Sanctum-style bearer tokens are gone).
 *
 * A sign-in is a row in personal_access_tokens (`kind` = refresh) and gives the client:
 *  - an access token: a JWT for 15 minutes (src/auth/jwt.ts), sent as `Bearer`;
 *  - a refresh token: opaque (`<session id>.<43 random chars>`; only its sha256 is
 *    stored), exchanged at POST /auth/refresh for a new pair.
 * Every request still reads the user, so blocking or a role change applies at once.
 */
@Injectable()
export class TokenService {
  constructor(@Inject(DB) private readonly db: Db) {}

  /**
   * A new session's access token (impersonation, tests). `ttlMs`: a shorter absolute
   * lifetime. `_abilities` is kept for the old signature: a session's abilities follow the role.
   */
  async issue(
    user: users,
    name: string,
    _abilities?: string[],
    ttlMs?: number,
  ): Promise<string> {
    return (await this.issueSession(user, name, ttlMs)).access_token;
  }

  /** The user and session behind a bearer token (an access JWT); null for anything else. */
  resolve(plain: string) {
    return looksLikeJwt(plain)
      ? this.resolveAccess(plain)
      : Promise.resolve(null);
  }

  /**
   * Whether a session can still be used: before its absolute end (`expires_at`) and used
   * within the idle window (30 days on the web, 90 elsewhere). Rows of the old long-lived
   * tokens (no kind) never are.
   */
  private isLive(row: {
    name: string;
    kind?: string | null;
    expires_at: Date | null;
    created_at: Date | null;
    last_used_at: Date | null;
  }): boolean {
    const now = Date.now();
    if (row.kind !== REFRESH_KIND) return false;
    if (row.expires_at && row.expires_at.getTime() < now) return false;
    const idle = isWebDevice(row.name)
      ? WEB_SESSION_IDLE_MS
      : MOBILE_IDLE_TTL_MS;
    const last = (row.last_used_at ?? row.created_at)?.getTime() ?? now;
    return last + idle >= now;
  }

  /** not in legacy (2026-11-29): the user's live sessions, newest use first (Settings → Sessions). */
  async sessions(userId: bigint) {
    const rows = await this.db.query.personal_access_tokens.findMany({
      where: and(
        eq(personal_access_tokens.tokenable_type, USER_MORPH),
        eq(personal_access_tokens.tokenable_id, userId),
      ),
      columns: {
        id: true,
        name: true,
        kind: true,
        last_used_at: true,
        created_at: true,
        expires_at: true,
      },
    });
    return rows
      .filter((r) => this.isLive(r))
      .sort(
        (a, b) =>
          (b.last_used_at ?? b.created_at ?? new Date(0)).getTime() -
          (a.last_used_at ?? a.created_at ?? new Date(0)).getTime(),
      );
  }

  /**
   * not in legacy (2026-11-29): a sign-in as an access/refresh session. The row is the
   * session (its id is the JWT's `sid`); `token` holds the refresh token's hash only.
   * `ttlMs`: a shorter absolute lifetime (login as: 1 hour, never extended).
   */
  async issueSession(
    user: users,
    name: string,
    ttlMs?: number,
  ): Promise<SessionTokens> {
    const secret = randomBytes(32).toString('base64url');
    const now = new Date();
    const max =
      ttlMs ??
      (isWebDevice(name) ? WEB_SESSION_MAX_MS : MOBILE_ABSOLUTE_TTL_MS);
    const [row] = await this.db
      .insert(personal_access_tokens)
      .values({
        tokenable_type: USER_MORPH,
        tokenable_id: user.id,
        name,
        token: sha256(secret),
        abilities: phpJsonEncode(abilitiesFor(user.role)),
        kind: REFRESH_KIND,
        last_used_at: now,
        expires_at: new Date(now.getTime() + max),
        created_at: now,
        updated_at: now,
      })
      .returning({ id: personal_access_tokens.id });
    return this.pair(user, row.id, name, `${row.id}.${secret}`);
  }

  private pair(
    user: users,
    sid: bigint,
    name: string,
    refresh: string,
  ): SessionTokens {
    return {
      token_type: 'Bearer',
      access_token: signAccess({
        sub: String(user.id),
        sid: String(sid),
        role: user.role,
        ...(name === 'impersonation' && { imp: true }),
      }),
      expires_in: ACCESS_TTL_S,
      refresh_token: refresh,
    };
  }

  /**
   * not in legacy (2026-11-29): a fresh access token for a refresh token, with the user's
   * current role; null (401) when the session is over or the account isn't active (then
   * every session of theirs ends). The refresh token is rotated: the old one is replaced,
   * except that a repeat within REFRESH_GRACE_MS (parallel requests, two tabs) gets the
   * same new one. Anything older is a stolen copy being replayed: the session ends.
   */
  async refresh(plain: unknown): Promise<SessionTokens | null> {
    const m = typeof plain === 'string' ? REFRESH_RE.exec(plain.trim()) : null;
    if (!m) return null;
    const id = BigInt(m[1]);
    const hash = sha256(m[2]);
    let row = await this.sessionRow(id);
    if (!row || row.kind !== REFRESH_KIND) return null;
    if (!this.isLive(row)) {
      await this.revoke(id);
      return null;
    }
    const user = await this.db.query.users.findFirst({
      where: eq(usersTable.id, row.tokenable_id),
    });
    if (!user || user.status !== 'active') {
      if (user) await this.revokeAll(user.id);
      return null;
    }

    if (same(row.token, hash)) {
      const secret = randomBytes(32).toString('base64url');
      const now = new Date();
      const [rotated] = await this.db
        .update(personal_access_tokens)
        .set({
          token: sha256(secret),
          previous_token: hash,
          rotated_at: now,
          grace_token: encryptSecret(secret),
          last_used_at: now,
          updated_at: now,
        })
        // Only if nobody rotated it meanwhile; the loser takes the grace path below.
        .where(
          and(
            eq(personal_access_tokens.id, id),
            eq(personal_access_tokens.token, hash),
          ),
        )
        .returning({ id: personal_access_tokens.id });
      if (rotated) return this.pair(user, id, row.name, `${id}.${secret}`);
      row = await this.sessionRow(id);
      if (!row) return null;
    }

    if (row.previous_token && same(row.previous_token, hash)) {
      const fresh =
        row.rotated_at &&
        Date.now() - row.rotated_at.getTime() <= REFRESH_GRACE_MS &&
        row.grace_token;
      if (fresh) {
        const secret = decryptSecret(row.grace_token!);
        return this.pair(user, id, row.name, `${id}.${secret}`);
      }
      // security: a replaced refresh token came back: someone holds a copy. End the session.
      await this.revoke(id);
    }
    return null;
  }

  private sessionRow(id: bigint) {
    return this.db.query.personal_access_tokens.findFirst({
      where: eq(personal_access_tokens.id, id),
    });
  }

  /**
   * not in legacy (2026-11-29): the user behind a valid access token whose session is
   * still open. The user is read on every request, so a block or role change applies at
   * once (the token's own role is only informational).
   */
  async resolveAccess(
    jwt: string,
  ): Promise<{ user: users; tokenId: bigint } | null> {
    const claims = verifyAccess(jwt);
    if (!claims || !/^\d{1,19}$/.test(claims.sid)) return null;
    const row = await this.sessionRow(BigInt(claims.sid));
    if (
      !row ||
      row.kind !== REFRESH_KIND ||
      row.tokenable_type !== USER_MORPH ||
      String(row.tokenable_id) !== claims.sub ||
      !this.isLive(row)
    )
      return null;
    const user = await this.db.query.users.findFirst({
      where: eq(usersTable.id, row.tokenable_id),
    });
    if (!user || user.status !== 'active') return null;
    return { user, tokenId: row.id };
  }

  /**
   * not in legacy (2026-11-29): deletes sessions and tokens that can no longer be used
   * (the rules of isLive), and forgets grace copies once their window has passed.
   * The worker runs it every hour. Returns the number of rows deleted.
   */
  async purgeExpired(): Promise<number> {
    const web = sql`name in ('web', 'web-handoff')`;
    const gone = await this.db
      .delete(personal_access_tokens)
      .where(
        // Old long-lived tokens (no kind) are no longer accepted: removed on the first run.
        sql`kind is null or expires_at < now()
          or (kind = ${REFRESH_KIND} and coalesce(last_used_at, created_at)
                < now() - (case when ${web} then interval '30 days' else interval '90 days' end))`,
      )
      .returning({ id: personal_access_tokens.id });
    await this.db
      .update(personal_access_tokens)
      .set({ grace_token: null })
      .where(
        sql`grace_token is not null and rotated_at < now() - interval '1 minute'`,
      );
    return gone.length;
  }

  /** not in legacy (2026-11-29): ends one of the user's own sessions; false when it isn't theirs. */
  async revokeOwn(userId: bigint, tokenId: bigint) {
    const gone = await this.db
      .delete(personal_access_tokens)
      .where(
        and(
          eq(personal_access_tokens.id, tokenId),
          eq(personal_access_tokens.tokenable_type, USER_MORPH),
          eq(personal_access_tokens.tokenable_id, userId),
        ),
      )
      .returning({ id: personal_access_tokens.id });
    return gone.length > 0;
  }

  /** Whether a session is a super admin's or institution admin's "Login as" one. */
  async isImpersonation(tokenId: bigint) {
    const row = await this.db.query.personal_access_tokens.findFirst({
      where: eq(personal_access_tokens.id, tokenId),
      columns: { name: true },
    });
    return row?.name === 'impersonation';
  }

  revoke(tokenId: bigint) {
    return this.db
      .delete(personal_access_tokens)
      .where(eq(personal_access_tokens.id, tokenId));
  }

  revokeAll(userId: bigint) {
    return this.db
      .delete(personal_access_tokens)
      .where(
        and(
          eq(personal_access_tokens.tokenable_type, USER_MORPH),
          eq(personal_access_tokens.tokenable_id, userId),
        ),
      );
  }

  /**
   * security: not in legacy. Signs a user out everywhere, optionally keeping
   * one token (the caller's own). Call it when an account is deactivated,
   * blocked, removed from a roster, or its password changes.
   */
  revokeAllForUser(userId: bigint, exceptTokenId?: bigint | null) {
    return this.db
      .delete(personal_access_tokens)
      .where(
        and(
          eq(personal_access_tokens.tokenable_type, USER_MORPH),
          eq(personal_access_tokens.tokenable_id, userId),
          exceptTokenId
            ? ne(personal_access_tokens.id, exceptTokenId)
            : undefined,
        ),
      );
  }

  /**
   * security: not in legacy. Ends the user's open lesson-video sessions (their HLS links
   * stop working at once). Call it with revokeAllForUser when an account is blocked or deactivated.
   */
  revokeVideoSessions(userId: bigint) {
    return this.db
      .update(video_sessions)
      .set({ revoked_at: new Date() })
      .where(
        and(
          eq(video_sessions.user_id, userId),
          isNull(video_sessions.revoked_at),
        ),
      );
  }
}
