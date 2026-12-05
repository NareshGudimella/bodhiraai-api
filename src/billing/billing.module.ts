import { Module } from '@nestjs/common';
import { BillingService } from './billing.service';
import { CheckoutController } from './checkout.controller';
import { IndividualPayments } from './individual-payments';
import { InvoiceService } from './invoice.service';
import { SchoolBillingController } from './school-billing.controller';
import { WebhookController } from './webhook.controller';

@Module({
  controllers: [CheckoutController, SchoolBillingController, WebhookController],
  providers: [BillingService, InvoiceService, IndividualPayments],
  exports: [BillingService],
})
export class BillingModule {}
