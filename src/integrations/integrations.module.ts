import { Global, Module } from '@nestjs/common';
import { IntegrationSettingsService } from './integration-settings.service';
import { Msg91Client } from './msg91.client';
import { SignupModeService } from '../billing/signup-mode.service';

/** not in legacy: provider settings from the super admin panel (Integrations). */
@Global()
@Module({
  // SignupModeService (the PMS sign-up switch) is global like the settings it reads:
  // sign-up (auth), pricing (billing) and the PMS (super) use it.
  providers: [IntegrationSettingsService, Msg91Client, SignupModeService],
  exports: [IntegrationSettingsService, Msg91Client, SignupModeService],
})
export class IntegrationsModule {}
