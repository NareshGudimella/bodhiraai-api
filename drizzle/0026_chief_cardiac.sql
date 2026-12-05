ALTER TABLE "invoices" ADD COLUMN "whatsapp_sent_at" timestamp (0);--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "delivery_error" text;--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "delivered_to" text;