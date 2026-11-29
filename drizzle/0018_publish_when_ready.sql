ALTER TABLE "chapters" ADD COLUMN "publish_when_ready" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "lessons" ADD COLUMN "publish_when_ready" boolean DEFAULT false NOT NULL;