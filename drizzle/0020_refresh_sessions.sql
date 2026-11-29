ALTER TABLE "personal_access_tokens" ADD COLUMN "kind" text;--> statement-breakpoint
ALTER TABLE "personal_access_tokens" ADD COLUMN "previous_token" text;--> statement-breakpoint
ALTER TABLE "personal_access_tokens" ADD COLUMN "rotated_at" timestamp (3);--> statement-breakpoint
ALTER TABLE "personal_access_tokens" ADD COLUMN "grace_token" text;