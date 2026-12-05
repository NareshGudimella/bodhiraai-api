import { Global, Module } from '@nestjs/common';
import { IntegrationSettingsService } from './integration-settings.service';
import { CmWhatsappClient } from './cm-whatsapp.client';
import { Msg91Client } from './msg91.client';

/** not in legacy: provider settings from the super admin panel (Integrations). */
@Global()
@Module({
  providers: [IntegrationSettingsService, Msg91Client, CmWhatsappClient],
  exports: [IntegrationSettingsService, Msg91Client, CmWhatsappClient],
})
export class IntegrationsModule {}
