ALTER TABLE "opt_outs" DROP CONSTRAINT "opt_outs_kind_value_pk";--> statement-breakpoint
ALTER TABLE "apps" ADD COLUMN "opt_out_locked_channels" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "opt_outs" ADD COLUMN "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL;--> statement-breakpoint
ALTER TABLE "opt_outs" ADD COLUMN "app_id" text;--> statement-breakpoint
ALTER TABLE "opt_outs" ADD COLUMN "channel" text;--> statement-breakpoint
ALTER TABLE "opt_outs" ADD COLUMN "source" text DEFAULT 'admin' NOT NULL;--> statement-breakpoint
ALTER TABLE "opt_outs" ADD CONSTRAINT "opt_outs_app_id_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."apps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "opt_outs_app_idx" ON "opt_outs" USING btree ("app_id","created_at");--> statement-breakpoint
ALTER TABLE "opt_outs" ADD CONSTRAINT "opt_outs_scope_unique" UNIQUE NULLS NOT DISTINCT("kind","value","app_id","channel");