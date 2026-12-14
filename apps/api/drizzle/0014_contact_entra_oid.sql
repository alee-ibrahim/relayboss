ALTER TABLE "contacts" ADD COLUMN "entra_oid" text;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "to_user" text;--> statement-breakpoint
ALTER TABLE "contacts" ADD CONSTRAINT "contacts_entra_oid_unique" UNIQUE("entra_oid");