ALTER TABLE "users" ADD COLUMN "referral_code" varchar(32);--> statement-breakpoint
CREATE INDEX "users_referral_code_index" ON "users" USING btree ("referral_code");