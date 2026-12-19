import { PROVIDERS } from './integrations';
import { templateParams, WHATSAPP_TEMPLATES } from './whatsapp-templates';

describe('WHATSAPP_TEMPLATES', () => {
  it('has one entry per template field of the whatsapp integration, and the other way round', () => {
    const fields = Object.keys(PROVIDERS.whatsapp).filter((f) =>
      f.endsWith('_template'),
    );
    expect(Object.keys(WHATSAPP_TEMPLATES).sort()).toEqual(fields.sort());
  });

  it('describes every template', () => {
    for (const [key, def] of Object.entries(WHATSAPP_TEMPLATES)) {
      expect(def.label).toBeTruthy();
      expect(def.when).toBeTruthy();
      expect(['utility', 'authentication']).toContain(def.category);
      expect(new Set(def.variables).size).toBe(def.variables.length);
      expect(key).toMatch(/^[a-z_]+_template$/);
    }
  });

  it('templateParams enforces the variable count', () => {
    expect(templateParams('test_template', [])).toEqual([]);
    expect(templateParams('welcome_template', ['A', 'link'])).toHaveLength(2);
    expect(() => templateParams('welcome_template', ['A'])).toThrow(/takes 2/);
    expect(() =>
      templateParams('plan_ended_template', ['a', 'b', 'c', 'd']),
    ).toThrow();
    // invite: {{4}} is optional
    expect(templateParams('invite_template', ['a', 'b', 'c'])).toHaveLength(3);
    expect(
      templateParams('invite_template', ['a', 'b', 'c', 'd']),
    ).toHaveLength(4);
    expect(() => templateParams('invite_template', ['a', 'b'])).toThrow();
  });
});
