ALTER TABLE "deliveries" ADD COLUMN "error_code" text;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "request_hash" text;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "plan" jsonb;