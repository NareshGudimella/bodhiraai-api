import { NoticeMail } from './notice-mail.service';
import type { MailMessage } from './mail.service';

const setup = (
  opts: { off?: string; admins?: object[]; fail?: boolean } = {},
) => {
  const sent: MailMessage[] = [];
  const whatsapp: unknown[][] = [];
  const db = {
    query: {
      schools: {
        findFirst: () =>
          Promise.resolve({
            name: 'Rainbow <School>',
            slug: 'rainbow',
            logo: null,
            settings: null,
          }),
      },
      users: { findMany: () => Promise.resolve(opts.admins ?? []) },
    },
  };
  const svc = new NoticeMail(
    db as never,
    {
      send: (m: MailMessage) => {
        if (opts.fail) return Promise.reject(new Error('smtp down'));
        sent.push(m);
        return Promise.resolve();
      },
    } as never,
    {
      get: (k: string) =>
        Promise.resolve(k === `emails.${opts.off}` ? false : null),
    } as never,
    {
      active: () => Promise.resolve({ account_ready_template: 'ready' }),
      sendTemplate: (...a: unknown[]) => {
        whatsapp.push(a);
        return Promise.resolve();
      },
    } as never,
  );
  return { svc, sent, whatsapp };
};
const admin = {
  name: 'Asha',
  email: 'asha@example.test',
  phone: '9876543210',
  school_id: 5n,
  role: 'admin',
};

describe('NoticeMail: creation emails', () => {
  it('emails the sign-in address and temporary password, escaped in the page, never on WhatsApp', async () => {
    const { svc, sent, whatsapp } = setup();
    await svc.accountCreated(admin, 'Te<mp>&9"x');
    expect(sent).toHaveLength(1);
    expect(sent[0].to.address).toBe('asha@example.test');
    expect(sent[0].text).toContain('Email: asha@example.test');
    expect(sent[0].text).toContain('Temporary password: Te<mp>&9"x');
    expect(sent[0].html).toContain('Te&lt;mp&gt;&amp;9&quot;x');
    expect(sent[0].html).toContain('Rainbow &lt;School&gt;');
    expect(sent[0].html).toContain('Institution Admin');
    expect(sent[0].html).not.toContain('<mp>');
    expect(whatsapp).toHaveLength(1);
    expect(JSON.stringify(whatsapp)).not.toContain('mp>');
  });

  it('without a password says who will give it', async () => {
    const { svc, sent } = setup();
    await svc.accountCreated(admin);
    expect(sent[0].text).not.toContain('Temporary password:');
    expect(sent[0].text).toContain('will give you a temporary password');
  });

  it('emails a new institution its code; nothing without an address or with the switch off', async () => {
    const school = {
      name: 'Rainbow',
      email: 'office@example.test',
      code: 'RB1',
    };
    const on = setup();
    await on.svc.schoolCreated(school);
    expect(on.sent[0].to.address).toBe('office@example.test');
    expect(on.sent[0].text).toContain('Institution code: RB1');
    await on.svc.schoolCreated({ ...school, email: null });
    expect(on.sent).toHaveLength(1);
    const off = setup({ off: 'school_created' });
    await off.svc.schoolCreated(school);
    expect(off.sent).toHaveLength(0);
  });

  it('emails a new branch once per address', async () => {
    const { svc, sent } = setup({
      admins: [admin, { name: 'Ravi', email: 'ravi@example.test' }],
    });
    await svc.branchCreated(
      { id: 5n, name: 'Rainbow', email: 'ASHA@example.test' },
      { name: 'North', code: null, address: null, city: 'Pune', state: null },
    );
    expect(sent.map((m) => m.to.address)).toEqual([
      'asha@example.test',
      'ravi@example.test',
    ]);
    expect(sent[0].text).toContain('Address: Pune');
  });

  it('a failed send never throws and never logs the password', async () => {
    const { svc } = setup({ fail: true });
    const log = jest.spyOn(svc['logger'], 'error').mockImplementation();
    await expect(
      svc.accountCreated(admin, 'Secret-123'),
    ).resolves.toBeUndefined();
    expect(log).toHaveBeenCalled();
    expect(JSON.stringify(log.mock.calls)).not.toContain('Secret-123');
  });
});
