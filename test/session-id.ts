/** The session (personal_access_tokens row) an access token belongs to: its JWT `sid` (tests only; not verified). */
export const sessionIdOf = (accessToken: string): bigint =>
  BigInt(
    (
      JSON.parse(
        Buffer.from(accessToken.split('.')[1], 'base64url').toString('utf8'),
      ) as { sid: string }
    ).sid,
  );
