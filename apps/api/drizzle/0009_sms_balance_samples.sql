CREATE TABLE "sms_balance_samples" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"balance" double precision NOT NULL,
	"checked_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "sms_balance_samples_checked_idx" ON "sms_balance_samples" USING btree ("checked_at");--> statement-breakpoint
-- Start the history with the last balance read before this version.
INSERT INTO "sms_balance_samples" ("provider", "balance", "checked_at")
SELECT "value"->>'provider', ("value"->>'balance')::double precision, ("value"->>'checked_at')::timestamptz
FROM "settings"
WHERE "key" = 'sms_balance'
	AND jsonb_typeof("value"->'balance') = 'number'
	AND "value"->>'provider' IS NOT NULL
	AND "value"->>'checked_at' IS NOT NULL;
