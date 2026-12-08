-- RelayBoss relays the content apps send; templates are gone. What was sent stays in deliveries.content.
ALTER TABLE "messages" ADD COLUMN "content" jsonb;--> statement-breakpoint
DROP INDEX IF EXISTS "messages_template_created_idx";--> statement-breakpoint
ALTER TABLE "messages" DROP COLUMN "template_key";--> statement-breakpoint
ALTER TABLE "messages" DROP COLUMN "lang";--> statement-breakpoint
ALTER TABLE "messages" DROP COLUMN "vars";--> statement-breakpoint
ALTER TABLE "apps" DROP COLUMN "allowed_templates";--> statement-breakpoint
DROP TABLE "template_variants";--> statement-breakpoint
DROP TABLE "templates";
