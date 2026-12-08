import type { PlanEntry } from "@relayboss/shared";
import { sql } from "drizzle-orm";
import {
  bigserial,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

export interface MessageSenders {
  email?: { address: string; name?: string | null; replyTo?: string | null };
  sms?: string;
  whatsapp?: string;
}

/**
 * What a delivery actually sent, captured when it was handed to the provider. Bodies are null when
 * MESSAGE_CONTENT_REDACT is on or after MESSAGE_CONTENT_RETENTION_DAYS (then `redacted` is true).
 */
export interface SentContent {
  to: string;
  from: string | null;
  from_name: string | null;
  reply_to: string | null;
  subject: string | null;
  text: string | null;
  html: string | null;
  /** Approved WhatsApp template (Meta), when the message went out as one. */
  whatsapp_template: { name: string; language: string; params: string[] } | null;
  redacted: boolean;
}

const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updatedAt = () => timestamp("updated_at", { withTimezone: true }).notNull().defaultNow();

/** A calling application (e.g. "helpdesk"). Its id is the template namespace. */
export const apps = pgTable("apps", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  /** Optional URL that receives delivered/read/failed callbacks. */
  statusWebhookUrl: text("status_webhook_url"),
  /** HMAC secret for signing status webhooks to this app. */
  webhookSecret: text("webhook_secret").notNull(),
  rateLimitPerMinute: integer("rate_limit_per_minute").notNull().default(120),
  /** Template keys this app may use. Null = every template in its own namespace. */
  allowedTemplates: text("allowed_templates").array(),
  /** WhatsApp sending identity (Evolution instance or Meta phone_number_id). Null = the global one. */
  whatsappSender: text("whatsapp_sender"),
  disabled: boolean("disabled").notNull().default(false),
  createdAt: createdAt(),
});

/** Sender identities an app may use: email from-addresses and SMS sender IDs. One default per channel. */
export const appSenders = pgTable(
  "app_senders",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    appId: text("app_id")
      .notNull()
      .references(() => apps.id, { onDelete: "cascade" }),
    channel: text("channel", { enum: ["email", "sms"] }).notNull(),
    /** Email from-address (lower case) or SMS sender ID. */
    value: text("value").notNull(),
    /** Email display name. */
    displayName: text("display_name"),
    /** Email reply-to address. */
    replyTo: text("reply_to"),
    isDefault: boolean("is_default").notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("app_senders_unique_idx").on(t.appId, t.channel, t.value),
    uniqueIndex("app_senders_default_idx")
      .on(t.appId, t.channel)
      .where(sql`${t.isDefault}`),
  ],
);

export const apiKeys = pgTable(
  "api_keys",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    appId: text("app_id")
      .notNull()
      .references(() => apps.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** First characters of the key, shown in the admin UI. */
    prefix: text("prefix").notNull(),
    /** SHA-256 of the full key. The key itself is never stored. */
    keyHash: text("key_hash").notNull(),
    /** What the key may do (messages:send, messages:read, attachments:write). */
    scopes: text("scopes").array().notNull().default(sql`'{messages:send,messages:read,attachments:write}'::text[]`),
    /** Channels the key may send on. Null = all. */
    allowedChannels: text("allowed_channels").array(),
    createdAt: createdAt(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("api_keys_hash_idx").on(t.keyHash)],
);

/** Admin API tokens for non-human clients (AI agents, scripts). Created by a signed-in admin. */
export const adminTokens = pgTable(
  "admin_tokens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    prefix: text("prefix").notNull(),
    /** SHA-256 of the token. The token itself is never stored. */
    tokenHash: text("token_hash").notNull(),
    /** admin:read and/or admin:write. */
    scopes: text("scopes").array().notNull(),
    createdBy: text("created_by").notNull(),
    createdByName: text("created_by_name"),
    createdAt: createdAt(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("admin_tokens_hash_idx").on(t.tokenHash)],
);

/** Audit trail of admin actions (signed-in admins and admin tokens). */
export const adminAudit = pgTable(
  "admin_audit",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    /** "user" (OIDC) or "token" (admin token). */
    actorKind: text("actor_kind", { enum: ["user", "token"] }).notNull(),
    /** OIDC subject or admin token id. */
    actorId: text("actor_id").notNull(),
    actorName: text("actor_name"),
    /** e.g. "PUT /templates/:id/variants" or "mcp:update_template". */
    action: text("action").notNull(),
    target: text("target"),
    status: integer("status"),
    detail: jsonb("detail").$type<Record<string, unknown>>(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("admin_audit_at_idx").on(t.at)],
);

export const templates = pgTable("templates", {
  id: uuid("id").primaryKey().defaultRandom(),
  /** Namespaced key: "<app>.<name>", e.g. "helpdesk.ticket_updated". */
  key: text("key").notNull().unique(),
  appId: text("app_id")
    .notNull()
    .references(() => apps.id, { onDelete: "cascade" }),
  description: text("description").notNull().default(""),
  /** Pinned email from-address; used when the sending app has it among its senders. */
  emailSender: text("email_sender"),
  /** Pinned SMS sender ID; used when the sending app has it among its senders. */
  smsSender: text("sms_sender"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const templateVariants = pgTable(
  "template_variants",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    templateId: uuid("template_id")
      .notNull()
      .references(() => templates.id, { onDelete: "cascade" }),
    channel: text("channel", { enum: ["whatsapp", "sms", "email"] }).notNull(),
    lang: text("lang", { enum: ["dv", "en"] }).notNull(),
    subject: text("subject"),
    body: text("body").notNull(),
    html: text("html"),
    metaTemplateName: text("meta_template_name"),
    metaLanguage: text("meta_language"),
    metaParams: text("meta_params").array(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("template_variants_unique_idx").on(t.templateId, t.channel, t.lang)],
);

export const messages = pgTable(
  "messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    appId: text("app_id")
      .notNull()
      .references(() => apps.id),
    idempotencyKey: text("idempotency_key"),
    /** SHA-256 of the canonical request body; a replay with the same key but another body is a 409. */
    requestHash: text("request_hash"),
    /** Routing plan with a reason per channel, as decided when the message was accepted. */
    plan: jsonb("plan").$type<PlanEntry[]>(),
    templateKey: text("template_key").notNull(),
    lang: text("lang", { enum: ["dv", "en"] }).notNull(),
    toPhone: text("to_phone"),
    toEmail: text("to_email"),
    vars: jsonb("vars").$type<Record<string, unknown>>().notNull().default({}),
    /** "auto" or an explicit channel list. */
    requestedChannels: jsonb("requested_channels").$type<"auto" | string[]>().notNull(),
    smsFallback: boolean("sms_fallback").notNull().default(false),
    /** Senders resolved when the message was accepted. Missing entries use the global defaults. */
    senders: jsonb("senders").$type<MessageSenders>().notNull().default({}),
    /** Audit snapshot of attachments: survives the 30-day blob retention. */
    attachments: jsonb("attachments")
      .$type<Array<{ id: string; filename: string; sha256: string; size: number; contentType: string }>>()
      .notNull()
      .default([]),
    status: text("status", { enum: ["queued", "sending", "delivered", "partial", "failed"] })
      .notNull()
      .default("queued"),
    /** API key the message was sent with (null for MCP test sends and rows from before this was recorded). */
    apiKeyId: uuid("api_key_id").references(() => apiKeys.id, { onDelete: "set null" }),
    /** Admin token that sent it through MCP (send_test_message). */
    adminTokenId: uuid("admin_token_id").references(() => adminTokens.id, { onDelete: "set null" }),
    /** Set when vars and sent bodies were removed by the retention job. */
    redactedAt: timestamp("redacted_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("messages_idempotency_idx").on(t.appId, t.idempotencyKey),
    // (created_at, id) is the cursor of the admin message list.
    index("messages_created_id_idx").on(t.createdAt, t.id),
    index("messages_app_created_idx").on(t.appId, t.createdAt),
    index("messages_template_created_idx").on(t.templateKey, t.createdAt),
    index("messages_status_created_idx").on(t.status, t.createdAt),
    index("messages_phone_created_idx").on(t.toPhone, t.createdAt),
    index("messages_email_created_idx").on(t.toEmail, t.createdAt),
    index("messages_idempotency_key_idx").on(t.idempotencyKey),
  ],
);

export const deliveries = pgTable(
  "deliveries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    messageId: uuid("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    channel: text("channel", { enum: ["whatsapp", "sms", "email"] }).notNull(),
    provider: text("provider"),
    providerMessageId: text("provider_message_id"),
    status: text("status", {
      enum: ["pending", "sent", "delivered", "read", "failed", "skipped", "cancelled"],
    })
      .notNull()
      .default("pending"),
    reason: text("reason"),
    /** Plain-language failure reason. */
    error: text("error"),
    /** Normalized failure code (see DELIVERY_ERROR_CODES in @relayboss/providers). */
    errorCode: text("error_code"),
    attempts: integer("attempts").notNull().default(0),
    /** Set on a WhatsApp delivery when an SMS fallback took over. */
    supersededBy: uuid("superseded_by"),
    /** The content as handed to the provider. */
    content: jsonb("content").$type<SentContent>(),
    /** Raw provider result of the last send attempt (ids, status, error body). */
    providerResponse: jsonb("provider_response").$type<Record<string, unknown>>(),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    /** First time the delivery reached delivered or read. */
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("deliveries_message_idx").on(t.messageId),
    index("deliveries_provider_idx").on(t.provider, t.providerMessageId),
    index("deliveries_poll_idx")
      .on(t.channel, t.status, t.updatedAt)
      .where(sql`${t.status} = 'sent'`),
  ],
);

/** Status history of every delivery: the audit trail. */
export const deliveryEvents = pgTable(
  "delivery_events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    deliveryId: uuid("delivery_id")
      .notNull()
      .references(() => deliveries.id, { onDelete: "cascade" }),
    status: text("status").notNull(),
    detail: jsonb("detail").$type<Record<string, unknown>>(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("delivery_events_delivery_idx").on(t.deliveryId)],
);

export const attachments = pgTable(
  "attachments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    appId: text("app_id")
      .notNull()
      .references(() => apps.id, { onDelete: "cascade" }),
    sha256: text("sha256").notNull(),
    size: integer("size").notNull(),
    contentType: text("content_type").notNull(),
    filename: text("filename").notNull(),
    /** Object key in the bucket; shared by every attachment with the same hash. */
    storageKey: text("storage_key").notNull(),
    createdAt: createdAt(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [index("attachments_sha_idx").on(t.sha256), index("attachments_expiry_idx").on(t.expiresAt)],
);

export const optOuts = pgTable(
  "opt_outs",
  {
    kind: text("kind", { enum: ["phone", "email"] }).notNull(),
    value: text("value").notNull(),
    reason: text("reason"),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.kind, t.value] })],
);

/** Cached "is this number on WhatsApp" lookups. */
export const whatsappContacts = pgTable("whatsapp_contacts", {
  phone: text("phone").primaryKey(),
  onWhatsapp: boolean("on_whatsapp").notNull(),
  provider: text("provider").notNull(),
  checkedAt: timestamp("checked_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Last known WhatsApp session state per sending instance (Evolution), from CONNECTION_UPDATE webhooks, the
 * 5-minute poll and admin status checks. `down_since` is set for the whole incident (close, then connecting, until
 * open again); auto routing sends SMS instead of WhatsApp meanwhile.
 */
export const whatsappConnections = pgTable("whatsapp_connections", {
  instance: text("instance").primaryKey(),
  provider: text("provider").notNull(),
  state: text("state", { enum: ["open", "connecting", "close"] }).notNull(),
  /** Why it closed, e.g. "logged_out" (null when open or unknown). */
  reason: text("reason"),
  /** Provider status code behind `reason` (Baileys, e.g. 401). */
  statusReason: integer("status_reason"),
  /** Where the last observation came from. */
  source: text("source", { enum: ["webhook", "poll", "check"] }).notNull(),
  /** When `state` last changed. */
  changedAt: timestamp("changed_at", { withTimezone: true }).notNull().defaultNow(),
  /** Last observation of any kind. */
  checkedAt: timestamp("checked_at", { withTimezone: true }).notNull().defaultNow(),
  /** Start of the current disconnection incident; null while connected. */
  downSince: timestamp("down_since", { withTimezone: true }),
  /** When operators were alerted about the current incident. */
  alertedAt: timestamp("alerted_at", { withTimezone: true }),
});
