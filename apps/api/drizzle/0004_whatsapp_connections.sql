CREATE TABLE "whatsapp_connections" (
	"instance" text PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"state" text NOT NULL,
	"reason" text,
	"status_reason" integer,
	"source" text NOT NULL,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"down_since" timestamp with time zone,
	"alerted_at" timestamp with time zone
);
