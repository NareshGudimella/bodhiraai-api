import {
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
  mixin,
  type Type,
} from '@nestjs/common';
import { ApiException } from '../common/http/api.exception';
import { DB, type Db } from '../db/db';
import type { users } from '../db/types';
import { planFeatures, type PlanFeatures } from './plan-features';

type Feature = 'ai_tutor' | 'pdf_downloads';
const LABEL: Record<Feature, string> = {
  ai_tutor: 'The AI tutor',
  pdf_downloads: 'PDF downloads',
};

/**
 * not in legacy (2026-11-29): 403 `plan_upgrade_required` when the student's plan doesn't
 * include `feature` (individual Basic). The web shows the feature and offers the upgrade.
 * Non-students pass; runs after the auth guards and the paywall.
 */
export function PlanFeatureGuard(feature: Feature): Type<CanActivate> {
  @Injectable()
  class Guard implements CanActivate {
    constructor(@Inject(DB) private readonly db: Db) {}
    async canActivate(ctx: ExecutionContext) {
      const { user } = ctx.switchToHttp().getRequest<{ user?: users }>();
      if (!user || user.role !== 'student') return true;
      const f: PlanFeatures = await planFeatures(this.db, user);
      if (f[feature]) return true;
      throw new ApiException(
        `${LABEL[feature]} is part of Individual Premium. Upgrade your plan to use it.`,
        403,
        'plan_upgrade_required',
      );
    }
  }
  return mixin(Guard);
}
