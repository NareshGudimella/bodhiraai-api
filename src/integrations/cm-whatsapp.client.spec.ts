import { CmWhatsappClient, cmNumber } from './cm-whatsapp.client';
import type { IntegrationSettingsService } from './integration-settings.service';
import { isConfigured, type WhatsappConfig } from './integrations';

const CFG: WhatsappConfig = {
  enabled: true,
  account_id: 'acct-1',
  api_key: 'tok-123',
  namespace: 'ns_1',
  sender: '+91 91334 56737',
  test_template: 'hello_bodhira',
  invite_template: null,
  invite_app_link: false,
  payment_template: null,
  invoice_template: null,
  verify_template: null,
  welcome_template: null,
  password_changed_template: null,
  account_ready_template: null,
  payment_failed_template: null,
  plan_reminder_template: null,
  plan_ended_template: null,
  plan_activated_template: null,
  language: 'en',
};

const client = () =>
  new CmWhatsappClient({
    get: () => Promise.resolve(CFG),
  } as unknown as IntegrationSettingsService);

const respond = (status: number, body: unknown) =>
  jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(new Response(JSON.stringify(body), { status }));

afterEach(() => jest.restoreAllMocks());

describe('cmNumber', () => {
  it('is 00 + country code + digits; 10 digits are Indian', () => {
    expect(cmNumber('+91 91334 56737')).toBe('00919133456737');
    expect(cmNumber('9133456737')).toBe('00919133456737');
    expect(cmNumber('0031612345678')).toBe('0031612345678');
  });
});

describe('CmWhatsappClient', () => {
  it('sends a template with the token, namespace and body parameters', async () => {
    const fetch = respond(200, {
      details: 'Created 1 message(s)',
      errorCode: 0,
      messages: [
        { status: 'Accepted', reference: 'ref-9', messageErrorCode: 0 },
      ],
    });
    await expect(
      client().sendTemplate(CFG, '9876543210', 'fee_due', ['Asha', '₹500']),
    ).resolves.toBe('ref-9');
    const [url, init] = fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://gw.messaging.cm.com/v1.0/message');
    expect((init.headers as Record<string, string>)['X-CM-PRODUCTTOKEN']).toBe(
      'tok-123',
    );
    const msg = JSON.parse(init.body as string).messages.msg[0];
    expect(msg).toMatchObject({
      from: '00919133456737',
      to: [{ number: '00919876543210' }],
      allowedChannels: ['WhatsApp'],
    });
    expect(msg.richContent.conversation[0].template.whatsapp).toEqual({
      namespace: 'ns_1',
      element_name: 'fee_due',
      language: { policy: 'deterministic', code: 'en' },
      components: [
        {
          type: 'body',
          parameters: [
            { type: 'text', text: 'Asha' },
            { type: 'text', text: '₹500' },
          ],
        },
      ],
    });
  });

  it('adds a URL button component per button parameter (authentication templates)', async () => {
    const fetch = respond(200, {
      errorCode: 0,
      messages: [{ status: 'Accepted', reference: 'ref-1' }],
    });
    await client().sendTemplate(
      CFG,
      '9876543210',
      'verify_code',
      ['123456'],
      undefined,
      ['123456'],
    );
    const init = fetch.mock.calls[0][1] as RequestInit;
    const msg = JSON.parse(init.body as string).messages.msg[0];
    expect(
      msg.richContent.conversation[0].template.whatsapp.components,
    ).toEqual([
      { type: 'body', parameters: [{ type: 'text', text: '123456' }] },
      {
        type: 'button',
        sub_type: 'url',
        index: 0,
        parameters: [{ type: 'text', text: '123456' }],
      },
    ]);
  });

  it("throws with CM.com's reason when the message is rejected", async () => {
    respond(400, {
      details: 'Created 0 message(s)',
      errorCode: 201,
      messages: [
        {
          status: 'Rejected',
          messageDetails: 'No account found',
          messageErrorCode: 101,
        },
      ],
    });
    await expect(client().sendText(CFG, '9876543210', 'hi')).rejects.toThrow(
      'CM.com: HTTP 400 No account found',
    );
  });

  it('refuses to send without the sender number (CM.com needs `from`)', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch');
    fetchSpy.mockClear();
    await expect(
      client().sendText({ ...CFG, sender: null }, '9876543210', 'hi'),
    ).rejects.toThrow('WhatsApp Business number');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('counts as configured only when enabled with an API key and namespace', () => {
    expect(isConfigured('whatsapp', CFG)).toBe(true);
    expect(isConfigured('whatsapp', { ...CFG, enabled: false })).toBe(false);
    expect(isConfigured('whatsapp', { ...CFG, api_key: null })).toBe(false);
    expect(isConfigured('whatsapp', { ...CFG, namespace: null })).toBe(false);
  });
});
