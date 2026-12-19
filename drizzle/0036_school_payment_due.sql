ALTER TABLE "payments" ADD COLUMN "cycle" text DEFAULT 'monthly' NOT NULL;--> statement-breakpoint
ALTER TABLE "schools" ADD COLUMN "payment_due" boolean DEFAULT false NOT NULL;