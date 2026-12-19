import type { ValidationFailed } from '../common/http/api.exception';
import { CatalogueController } from './catalogue.controller';

type Priv = {
  validatePlan(b: unknown, p?: unknown): Promise<Record<string, unknown>>;
  planPayload(d: Record<string, unknown>): Record<string, unknown>;
};
const ctl = Object.create(CatalogueController.prototype) as Priv;
const base = { name: 'Growth', monthly_price: 1, yearly_price: 1 };

describe('plan limits when adding a plan', () => {
  it('asks for all three on a school plan', async () => {
    const e = await ctl
      .validatePlan({ ...base, audience: 'school' })
      .catch((x: unknown) => x as ValidationFailed);
    const body = (e as ValidationFailed).getResponse() as { errors: object };
    expect(Object.keys(body.errors).sort()).toEqual([
      'max_branches',
      'max_students',
      'max_teachers',
    ]);
  });

  it('saves them; a student plan needs and keeps none', async () => {
    const limits = { max_teachers: 50, max_students: 1000, max_branches: 3 };
    const school = await ctl.validatePlan({
      ...base,
      key: null,
      audience: 'school',
      ...limits,
    });
    expect(ctl.planPayload(school)).toMatchObject(limits);
    const student = await ctl.validatePlan({
      ...base,
      key: null,
      audience: 'individual',
    });
    expect(ctl.planPayload(student)).toMatchObject({
      max_teachers: null,
      max_students: null,
      max_branches: null,
    });
  });
});
