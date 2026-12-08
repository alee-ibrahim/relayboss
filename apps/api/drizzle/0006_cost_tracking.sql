CREATE TABLE "settings" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb NOT NULL,
	"updated_by" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "deliveries" ADD COLUMN "cost_amount" numeric(14, 6);--> statement-breakpoint
ALTER TABLE "deliveries" ADD COLUMN "cost_currency" text;--> statement-breakpoint
ALTER TABLE "deliveries" ADD COLUMN "cost_source" text;--> statement-breakpoint
ALTER TABLE "deliveries" ADD COLUMN "units" integer;--> statement-breakpoint
ALTER TABLE "deliveries" ADD COLUMN "cost_detail" jsonb;--> statement-breakpoint
CREATE INDEX "deliveries_channel_sent_idx" ON "deliveries" USING btree ("channel","sent_at");