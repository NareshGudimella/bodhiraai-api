import { ACCESS_TTL_S, looksLikeJwt, signAccess, verifyAccess } from './jwt';

const ENV_A = { APP_SECRET: Buffer.alloc(32, 1).toString('base64') };
const ENV_B = { APP_SECRET: Buffer.alloc(32, 2).toString('base64') };
const claims = { sub: '42', sid: '7', role: 'teacher' };
const NOW = Date.UTC(2026, 10, 29, 12);
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');

describe('access tokens (JWT, not in legacy)', () => {
  it('round-trips the claims for 15 minutes, with issuer and audience', () => {
    const t = signAccess(claims, NOW, ENV_A);
    expect(looksLikeJwt(t)).toBe(true);
    const c = verifyAccess(t, NOW + 60_000, ENV_A)!;
    expect(c).toMatchObject({ ...claims, iss: 'bodhira-api', aud: 'bodhira' });
    expect(c.exp - c.iat).toBe(ACCESS_TTL_S);
    // 30 s of clock leeway, then refused.
    expect(
      verifyAccess(t, NOW + (ACCESS_TTL_S + 20) * 1000, ENV_A),
    ).not.toBeNull();
    expect(verifyAccess(t, NOW + (ACCESS_TTL_S + 40) * 1000, ENV_A)).toBeNull();
  });

  it('refuses another key, a changed payload, alg none and junk', () => {
    const t = signAccess(claims, NOW, ENV_A);
    expect(verifyAccess(t, NOW, ENV_B)).toBeNull();
    const [h, , s] = t.split('.');
    const forged = b64({
      ...claims,
      role: 'super_admin',
      iss: 'bodhira-api',
      aud: 'bodhira',
      iat: NOW / 1000,
      exp: NOW / 1000 + 900,
    });
    expect(verifyAccess(`${h}.${forged}.${s}`, NOW, ENV_A)).toBeNull();
    const none = b64({ alg: 'none', typ: 'JWT' });
    expect(verifyAccess(`${none}.${forged}.`, NOW, ENV_A)).toBeNull();
    expect(verifyAccess(`${none}.${forged}.${s}`, NOW, ENV_A)).toBeNull();
    for (const junk of ['', 'a.b', 'a.b.c', '12|abcdef', `${h}.%%%.${s}`])
      expect(verifyAccess(junk, NOW, ENV_A)).toBeNull();
    expect(looksLikeJwt('12|abcdef')).toBe(false);
  });

  it('refuses a token issued in the future (beyond the leeway)', () => {
    const t = signAccess(claims, NOW + 5 * 60_000, ENV_A);
    expect(verifyAccess(t, NOW, ENV_A)).toBeNull();
  });
});
