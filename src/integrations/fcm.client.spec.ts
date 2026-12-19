import { generateKeyPairSync } from 'node:crypto';
import { FcmClient, parseServiceAccount, signJwt } from './fcm.client';
import type { IntegrationSettingsService } from './integration-settings.service';
import type { FirebaseConfig } from './integrations';

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const cfg: FirebaseConfig = {
  enabled: true,
  project_id: 'demo-proj',
  client_email: null,
  service_account: JSON.stringify({
    type: 'service_account',
    client_email: 'a@b.iam.gserviceaccount.com',
    private_key: privateKey,
  }),
};

describe('fcm client', () => {
  afterEach(() => jest.restoreAllMocks());

  it('rejects key files that are not service accounts', () => {
    expect(() => parseServiceAccount('nope')).toThrow('not valid JSON');
    expect(() => parseServiceAccount('{"type":"authorized_user"}')).toThrow(
      'service_account',
    );
    expect(parseServiceAccount(cfg.service_account!).client_email).toBe(
      'a@b.iam.gserviceaccount.com',
    );
  });

  it('signs a three-part RS256 JWT', () => {
    const [h, c] = signJwt('a@b.c', privateKey, 1_000_000).split('.');
    expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toEqual({
      alg: 'RS256',
      typ: 'JWT',
    });
    expect(JSON.parse(Buffer.from(c, 'base64url').toString())).toMatchObject({
      iss: 'a@b.c',
      iat: 1000,
      exp: 4600,
    });
  });

  it('caches the access token and maps dead tokens to "invalid"', async () => {
    let oauth = 0;
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockImplementation((input, init) => {
        if ((input as string).includes('oauth2')) {
          oauth++;
          return Promise.resolve(
            new Response('{"access_token":"t","expires_in":3600}'),
          );
        }
        const token = (
          JSON.parse(init?.body as string) as { message: { token: string } }
        ).message.token;
        return Promise.resolve(
          token === 'dead'
            ? new Response(
                '{"error":{"status":"INVALID_ARGUMENT","message":"The registration token is not a valid FCM registration token"}}',
                { status: 400 },
              )
            : token === 'boom'
              ? new Response('{}', { status: 500 })
              : new Response('{}'),
        );
      });
    const fcm = new FcmClient({} as IntegrationSettingsService);
    expect(await fcm.send(cfg, 'ok', 't', 'b', {})).toBe('sent');
    expect(await fcm.send(cfg, 'dead', 't', 'b', {})).toBe('invalid');
    await expect(fcm.send(cfg, 'boom', 't', 'b', {})).rejects.toThrow(
      'FCM: HTTP 500',
    );
    expect(oauth).toBe(1);
    expect(fetchSpy).toHaveBeenCalledTimes(4);
  });
});
