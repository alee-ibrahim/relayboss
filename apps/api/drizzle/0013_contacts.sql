CREATE TABLE "contacts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text,
	"phone" text,
	"email" text,
	"organisation" text,
	"notes" text,
	"whatsapp_confirmed" boolean DEFAULT false NOT NULL,
	"whatsapp_confirmed_by" text,
	"whatsapp_confirmed_at" timestamp with time zone,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "contacts_phone_unique" UNIQUE("phone"),
	CONSTRAINT "contacts_email_unique" UNIQUE("email"),
	CONSTRAINT "contacts_phone_or_email" CHECK ("contacts"."phone" is not null or "contacts"."email" is not null)
);
--> statement-breakpoint
CREATE INDEX "contacts_name_idx" ON "contacts" USING btree ("name");--> statement-breakpoint
-- Carry over every number an admin ticked or unticked "WhatsApp confirmed" on (the only rows with admin data);
-- plain lookups stay in whatsapp_contacts as the lookup cache.
INSERT INTO "contacts" ("phone", "whatsapp_confirmed", "whatsapp_confirmed_by", "whatsapp_confirmed_at", "created_by", "created_at", "updated_at")
SELECT "phone", "whatsapp_confirmed", "whatsapp_confirmed_by", "whatsapp_confirmed_at", "whatsapp_confirmed_by",
	coalesce("whatsapp_confirmed_at", now()), coalesce("whatsapp_confirmed_at", now())
FROM "whatsapp_contacts"
WHERE "whatsapp_confirmed" OR "whatsapp_confirmed_at" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "whatsapp_contacts" DROP COLUMN "whatsapp_confirmed";--> statement-breakpoint
ALTER TABLE "whatsapp_contacts" DROP COLUMN "whatsapp_confirmed_by";--> statement-breakpoint
ALTER TABLE "whatsapp_contacts" DROP COLUMN "whatsapp_confirmed_at";