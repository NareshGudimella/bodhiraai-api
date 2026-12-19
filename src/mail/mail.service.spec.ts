import { SESv2Client, type SendEmailCommand } from '@aws-sdk/client-sesv2';
import { defaultMailConfig, productionMailProblem } from './mail-config';
import { decryptSecret, encryptSecret, mailKey } from './mail-crypto';
import { MailService, sanitizeMailError } from './mail.service';
import type { MailSettingsService } from './mail-settings.service';

const KEY = Buffer.alloc(32, 7).toString('base64');

describe('mail-crypto', () => {
  const env = { NODE_ENV: 'test', APP_SECRET: KEY };

  it('round-trips and never stores plaintext', () => {
    const stored = encryptSecret('s3cret-pässword', env);
    expect(stored).toMatch(/^v1:/);
    expect(stored).not.toContain('s3cret');
    expect(decryptSecret(stored, env)).toBe('s3cret-pässword');
    // random IV: same input, different ciphertext
    expect(encryptSecret('s3cret-pässword', env)).not.toBe(stored);
  });

  // security: not in legacy: a shortened GCM tag is refused (authTagLength is pinned to 16).
  it('rejects a truncated authentication tag', () => {
    const stored = encryptSecret('x', env);
    const [iv, tag, data] = stored.slice(3).split('.');
    const short = Buffer.from(tag, 'base64url').subarray(0, 4);
    expect(() =>
      decryptSecret(
        `${stored.slice(0, 3)}${iv}.${short.toString('base64url')}.${data}`,
        env,
      ),
    ).toThrow();
  });

  it('accepts a hex APP_SECRET and rejects tampering or the wrong key', () => {
    const hex = { NODE_ENV: 'test', APP_SECRET: 'ab'.repeat(32) };
    expect(decryptSecret(encryptSecret('x', hex), hex)).toBe('x');
    const stored = encryptSecret('x', env);
    expect(() => decryptSecret(stored, hex)).toThrow();
    expect(() => decryptSecret(stored.slice(0, -2) + 'AA', env)).toThrow();
  });

  it('requires a 32-byte APP_SECRET; only development may omit it', () => {
    expect(() =>
      mailKey({ NODE_ENV: 'production', APP_SECRET: 'short' }),
    ).toThrow(/32 bytes/);
    expect(() => mailKey({ NODE_ENV: 'production' })).toThrow(/not set/);
    expect(mailKey({ NODE_ENV: 'development' })).toHaveLength(32);
  });
});

describe('defaultMailConfig (nothing saved)', () => {
  it('is the log mailer; the MAIL_* environment is not read', () => {
    const old = process.env.MAIL_MAILER;
    process.env.MAIL_MAILER = 'smtp';
    try {
      expect(defaultMailConfig()).toMatchObject({
        source: 'none',
        mailer: 'log',
        host: null,
        port: 587,
        encryption: 'none',
      });
    } finally {
      if (old === undefined) delete process.env.MAIL_MAILER;
      else process.env.MAIL_MAILER = old;
    }
  });
});

describe('productionMailProblem', () => {
  const prod = { NODE_ENV: 'production' };
  it('only a complete smtp config is usable in production', () => {
    const cfg = (mailer: string, host: string | null = null) => ({
      ...defaultMailConfig(),
      mailer,
      host,
    });
    for (const mailer of ['log', 'array']) {
      expect(productionMailProblem(cfg(mailer), prod)).toMatch(/needs "smtp"/);
    }
    expect(productionMailProblem(cfg('smtp'), prod)).toMatch(/no SMTP host/);
    expect(productionMailProblem(cfg('smtp', 'h'), prod)).toBeNull();
  });
  it('allows anything outside production', () => {
    expect(
      productionMailProblem(defaultMailConfig(), { NODE_ENV: 'test' }),
    ).toBeNull();
  });
});

// not in legacy (2026-12-06): the `ses` mailer.
describe('ses mailer', () => {
  const ses = {
    ...defaultMailConfig(),
    mailer: 'ses',
    region: 'ap-south-1',
    configSet: 'bodhira-set',
    fromAddress: 'noreply@example.test',
    fromName: 'Bodhira',
  };
  const svc = (cfg = ses) =>
    new MailService({
      effective: () => Promise.resolve(cfg),
    } as unknown as MailSettingsService);

  it('production accepts a complete ses config only with a region', () => {
    const prod = { NODE_ENV: 'production' };
    expect(productionMailProblem(ses, prod)).toBeNull();
    expect(productionMailProblem({ ...ses, region: null }, prod)).toMatch(
      /no SES region/,
    );
  });

  it('sends raw MIME with the attachment through the SES client', async () => {
    const send = jest
      .spyOn(SESv2Client.prototype, 'send')
      .mockImplementation(() => Promise.resolve({ MessageId: 'abc' }) as never);
    try {
      await svc().send({
        to: { address: 'to@example.test', name: 'Tess' },
        subject: 'Invoice',
        text: 'hello',
        attachments: [
          {
            filename: 'inv.pdf',
            content: Buffer.from('%PDF-fake'),
            contentType: 'application/pdf',
          },
        ],
      });
      const cmd = send.mock.calls[0][0] as SendEmailCommand;
      expect(cmd.input.FromEmailAddress).toContain('noreply@example.test');
      expect(cmd.input.Destination?.ToAddresses).toEqual(['to@example.test']);
      expect(cmd.input.ConfigurationSetName).toBe('bodhira-set');
      const raw = Buffer.from(cmd.input.Content!.Raw!.Data!).toString();
      expect(raw).toContain('filename=inv.pdf');
      expect(raw).toContain('Subject: Invoice');
    } finally {
      send.mockRestore();
    }
  });

  it('caches the client and rebuilds it when the config changes', () => {
    const s = svc();
    const a = s.sesTransporter(ses);
    expect(s.sesTransporter(ses)).toBe(a);
    expect(s.sesTransporter({ ...ses, region: 'eu-west-1' })).not.toBe(a);
  });

  it('maps SES errors to plain messages without keys', () => {
    const rejected = Object.assign(
      new Error('Email address is not verified.'),
      {
        name: 'MessageRejected',
      },
    );
    expect(sanitizeMailError(rejected, ses)).toMatch(
      /^SES rejected the message: verify the From address/,
    );
    const creds = Object.assign(new Error('token AKIAXXXXXXXX invalid'), {
      name: 'UnrecognizedClientException',
    });
    expect(sanitizeMailError(creds, ses)).toBe('SES rejected the credentials.');
    const other = sanitizeMailError(
      new Error('boom AKIAEXAMPLE1234 / sekret-key-value'),
      {
        ...ses,
        accessKeyId: 'AKIAEXAMPLE1234',
        secretAccessKey: 'sekret-key-value',
      },
    );
    expect(other).toBe('boom *** / ***');
  });
});

describe('MailService', () => {
  const settings = (mailer: string, host: string | null = null) =>
    ({
      effective: () =>
        Promise.resolve({ ...defaultMailConfig(), mailer, host }),
    }) as unknown as MailSettingsService;
  const msg = {
    to: { address: 'a@example.com' },
    subject: 's',
    text: 'RESET LINK https://x/reset/abc',
  };

  it('in production refuses log without writing the body anywhere', async () => {
    const old = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const svc = new MailService(settings('log'));
      const logged: string[] = [];
      for (const level of ['log', 'error', 'warn'] as const) {
        jest
          .spyOn(svc['logger'], level)
          .mockImplementation((m: unknown) => void logged.push(String(m)));
      }
      await expect(svc.send(msg)).rejects.toThrow(/not configured/);
      expect(logged.join('\n')).toMatch(/not configured/);
      expect(logged.join('\n')).not.toContain('RESET LINK');
      expect(svc.sent).toHaveLength(0);
    } finally {
      process.env.NODE_ENV = old;
    }
  });

  it('keeps the array mailer for tests and logs with the log mailer outside production', async () => {
    const arr = new MailService(settings('array'));
    await arr.send(msg);
    expect(arr.sent).toHaveLength(1);
    const log = new MailService(settings('log'));
    const spy = jest.spyOn(log['logger'], 'log').mockImplementation();
    await log.send(msg);
    expect(spy).toHaveBeenCalled();
  });

  it('sendTest reports a sanitised error', async () => {
    const svc = new MailService(settings('nope'));
    jest.spyOn(svc['logger'], 'warn').mockImplementation();
    const r = await svc.sendTest('a@example.com');
    expect(r).toEqual({ sent: false, error: 'Mailer [nope] is not defined.' });
  });
});

describe('sanitizeMailError', () => {
  it('removes credentials and bounds the length', () => {
    const cfg = {
      ...defaultMailConfig(),
      username: 'mailuser',
      password: 'hunter2hunter2',
    };
    const out = sanitizeMailError(
      new Error(`Invalid login mailuser / hunter2hunter2\n${'x'.repeat(400)}`),
      cfg,
    );
    expect(out).not.toContain('hunter2');
    expect(out).not.toContain('mailuser');
    expect(out.length).toBeLessThanOrEqual(301);
  });
});
