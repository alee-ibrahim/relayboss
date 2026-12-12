ALTER TABLE "whatsapp_contacts" ADD COLUMN "whatsapp_confirmed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "whatsapp_contacts" ADD COLUMN "whatsapp_confirmed_by" text;--> statement-breakpoint
ALTER TABLE "whatsapp_contacts" ADD COLUMN "whatsapp_confirmed_at" timestamp with time zone;