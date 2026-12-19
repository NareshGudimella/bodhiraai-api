ALTER TABLE "payments" ADD COLUMN "tax_rate_bps" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "tax_paise" bigint DEFAULT 0 NOT NULL;