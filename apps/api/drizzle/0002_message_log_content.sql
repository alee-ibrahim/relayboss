DROP INDEX "messages_created_idx";--> statement-breakpoint
ALTER TABLE "deliveries" ADD COLUMN "content" jsonb;--> statement-breakpoint
ALTER TABLE "deliveries" ADD COLUMN "provider_response" jsonb;--> statement-breakpoint
ALTER TABLE "deliveries" ADD COLUMN "sent_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "deliveries" ADD COLUMN "delivered_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "api_key_id" uuid;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "admin_token_id" uuid;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "redacted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_api_key_id_api_keys_id_fk" FOREIGN KEY ("api_key_id") REFERENCES "public"."api_keys"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_admin_token_id_admin_tokens_id_fk" FOREIGN KEY ("admin_token_id") REFERENCES "public"."admin_tokens"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "messages_created_id_idx" ON "messages" USING btree ("created_at","id");--> statement-breakpoint
CREATE INDEX "messages_template_created_idx" ON "messages" USING btree ("template_key","created_at");--> statement-breakpoint
CREATE INDEX "messages_status_created_idx" ON "messages" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "messages_phone_created_idx" ON "messages" USING btree ("to_phone","created_at");--> statement-breakpoint
CREATE INDEX "messages_email_created_idx" ON "messages" USING btree ("to_email","created_at");--> statement-breakpoint
CREATE INDEX "messages_idempotency_key_idx" ON "messages" USING btree ("idempotency_key");--> statement-breakpoint
-- Backfill delivery timings from the status history so analytics cover older messages too.
UPDATE "deliveries" d SET "sent_at" = e."at" FROM (
	SELECT "delivery_id", min("at") AS "at" FROM "delivery_events" WHERE "status" IN ('sent', 'delivered', 'read') GROUP BY "delivery_id"
) e WHERE e."delivery_id" = d."id" AND d."sent_at" IS NULL;--> statement-breakpoint
UPDATE "deliveries" d SET "delivered_at" = e."at" FROM (
	SELECT "delivery_id", min("at") AS "at" FROM "delivery_events" WHERE "status" IN ('delivered', 'read') GROUP BY "delivery_id"
) e WHERE e."delivery_id" = d."id" AND d."delivered_at" IS NULL;