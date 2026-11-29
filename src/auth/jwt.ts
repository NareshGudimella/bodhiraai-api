import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { derivedKey } from '../config/app-secret';

/**
 * not in legacy (2026-11-29): the 15-minute access token, a compact JWT (RFC 7519) signed
 * with HS256. Only this API signs and checks it, so a shared key is enough: derived from
 * APP_SECRET (purpose `jwt`); `kid` names it, so a new APP_SECRET just ends current access
 * tokens (clients refresh). The payload is encoded, not encrypted: ids and the role only.
 */
export const ACCESS_TTL_S = 15 * 60;
const ISSUER = 'bodhira-api';
const AUDIENCE = 'bodhira';
/** Clock difference tolerated between the API instances (and the web server deciding to refresh). */
const LEEWAY_S = 30;
/** Development and tests only (APP_SECRET unset outside production; production refuses to start). */
const DEV_KEY = Buffer.from('bodhira-dev-jwt-key-not-for-production-use!!');

export interface AccessClaims {
  /** The user's id. */
  sub: string;
  /** The session (personal_access_tokens row) the token belongs to. */
  sid: string;
  /** The role when issued (informational: every request reads the user's current role). */
  role: string;
  /** A "login as" session (a super admin or manager viewing as this user). */
  imp?: boolean;
  iss: string;
  aud: string;
  iat: number;
  exp: number;
  jti: string;
}

const b64 = (v: Buffer | string) => Buffer.from(v).toString('base64url');

/** The process's own key, derived once (APP_SECRET doesn't change while it runs). */
let processKey: { k: Buffer; kid: string } | null = null;

function key(env: NodeJS.ProcessEnv = process.env) {
  if (env === process.env) return (processKey ??= deriveKey(env));
  return deriveKey(env);
}

function deriveKey(env: NodeJS.ProcessEnv) {
  const hex = derivedKey('jwt', env);
  const k = hex ? Buffer.from(hex, 'hex') : DEV_KEY;
  // kid: a short fingerprint, so a token signed with another key is refused without a guess.
  return {
    k,
    kid: createHmac('sha256', k).update('kid').digest('base64url').slice(0, 8),
  };
}

export function signAccess(
  claims: { sub: string; sid: string; role: string; imp?: boolean },
  now = Date.now(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  const { k, kid } = key(env);
  const iat = Math.floor(now / 1000);
  const header = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT', kid }));
  const payload = b64(
    JSON.stringify({
      ...claims,
      iss: ISSUER,
      aud: AUDIENCE,
      iat,
      exp: iat + ACCESS_TTL_S,
      jti: randomBytes(12).toString('base64url'),
    } satisfies AccessClaims),
  );
  const sig = createHmac('sha256', k)
    .update(`${header}.${payload}`)
    .digest('base64url');
  return `${header}.${payload}.${sig}`;
}

/** A JWT-shaped bearer token (vs the long-lived `<id>|<secret>` tokens). */
export const looksLikeJwt = (t: string) =>
  /^eyJ[\w-]*\.[\w-]+\.[\w-]+$/.test(t);

/** The claims of a valid, unexpired access token signed with our key; null otherwise. */
export function verifyAccess(
  token: string,
  now = Date.now(),
  env: NodeJS.ProcessEnv = process.env,
): AccessClaims | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [h, p, s] = parts;
  let header: { alg?: unknown; kid?: unknown };
  let claims: Partial<AccessClaims>;
  try {
    header = JSON.parse(
      Buffer.from(h, 'base64url').toString('utf8'),
    ) as typeof header;
    claims = JSON.parse(
      Buffer.from(p, 'base64url').toString('utf8'),
    ) as typeof claims;
  } catch {
    return null;
  }
  const { k, kid } = key(env);
  // Only HS256 with our key id: no "alg: none", no algorithm switching.
  if (header.alg !== 'HS256' || header.kid !== kid) return null;
  const expected = createHmac('sha256', k).update(`${h}.${p}`).digest();
  const given = Buffer.from(s, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected))
    return null;
  const t = Math.floor(now / 1000);
  if (
    claims.iss !== ISSUER ||
    claims.aud !== AUDIENCE ||
    typeof claims.sub !== 'string' ||
    typeof claims.sid !== 'string' ||
    typeof claims.exp !== 'number' ||
    typeof claims.iat !== 'number' ||
    claims.exp + LEEWAY_S < t ||
    claims.iat - LEEWAY_S > t
  )
    return null;
  return claims as AccessClaims;
}
