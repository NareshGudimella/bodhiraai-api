ALTER TABLE "mail_settings" ADD COLUMN "region" "citext";--> statement-breakpoint
ALTER TABLE "mail_settings" ADD COLUMN "access_key_id" text;--> statement-breakpoint
ALTER TABLE "mail_settings" ADD COLUMN "secret_enc" text;--> statement-breakpoint
ALTER TABLE "mail_settings" ADD COLUMN "config_set" text;