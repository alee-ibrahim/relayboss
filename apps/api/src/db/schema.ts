import type { EmailLayoutOptions, MessageContent, PlanEntry } from "@relayboss/shared";
import { sql } from "drizzle-orm";
import {
  bigserial,
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  unique,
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

/** How a delivery's cost was worked out (shown in the message detail). */
export interface CostDetail {
  /** SMS: gsm7 or ucs2. */
  encoding?: string;
  /** Meta pricing category (from the status webhook, or assumed at send time). */
  category?: string;
  billable?: boolean;
  pricing_model?: string;
  pricing_type?: string;
  /** Rate per unit that was applied (estimated costs). */
  rate?: number;
  /** Email: position in the calendar month and whether it fell in the free tier. */
  month_index?: number;
  free_tier?: boolean;
  /** Provider-reported amount, verbatim. */
  provider_amount?: number;
}

const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updatedAt = () => timestamp("updated_at", { withTimezone: true }).notNull().defaultNow();

/** A calling application (e.g. "helpdesk"). */
export const apps = pgTable("apps", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  /** Optional URL that receives delivered/read/failed callbacks. */
  statusWebhookUrl: text("status_webhook_url"),
  /** HMAC secret for signing status webhooks to this app. */
  webhookSecret: text("webhook_secret").notNull(),
  rateLimitPerMinute: integer("rate_limit_per_minute").notNull().default(120),
  /** WhatsApp sending identity (Evolution instance or Meta phone_number_id). Null = the global one. */
  whatsappSender: text("whatsapp_sender"),
  /** Default email header/footer for text/Markdown messages, set by an admin. Null = none (RelayBoss adds none). */
  emailLayout: jsonb("email_layout").$type<EmailLayoutOptions>(),
  /**
   * Channels recipients cannot opt out of for this app (e.g. SMS for one-time codes or security alerts): opt-outs
   * of any scope are ignored on them for this app, and the app cannot add opt-outs for them. Empty = all honoured.
   */
  optOutLockedChannels: text("opt_out_locked_channels", { enum: ["whatsapp", "sms", "email"] })
    .array()
    .notNull()
    .default(sql`'{}'::text[]`),
  /**
   * Origin (scheme, host and port, e.g. https://helpdesk.example.com) that links in this app's notifications must be
   * on (POST /v1/notifications). Null = the app cannot send notification links.
   */
  linkOrigin: text("link_origin"),
  disabled:boolean("disabled").notNull().default(false),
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
    /** e.g. "POST /opt-outs" or "mcp:add_opt_out". */
    action: text("action").notNull(),
    target: text("target"),
    status: integer("status"),
    detail: jsonb("detail").$type<Record<string, unknown>>(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("admin_audit_at_idx").on(t.at)],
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
    /** The content the app sent (HTML sanitized). Cleared by the retention job (redacted_at). */
    content: jsonb("content").$type<MessageContent>(),
    toPhone: text("to_phone"),
    toEmail: text("to_email"),
    /** Entra object id from `to.user`, when the app addressed a person (phone/email then come from their contact). */
    toUser: text("to_user"),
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
    status: text("status", { enum: ["queued", "sending", "sent", "delivered", "partial", "failed"] })
      .notNull()
      .default("queued"),
    /** API key the message was sent with (null for MCP test sends and rows from before this was recorded). */
    apiKeyId: uuid("api_key_id").references(() => apiKeys.id, { onDelete: "set null" }),
    /** Admin token that sent it through MCP (send_test_message). */
    adminTokenId: uuid("admin_token_id").references(() => adminTokens.id, { onDelete: "set null" }),
    /** Set when the content and sent bodies were removed by the retention job. */
    redactedAt: timestamp("redacted_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("messages_idempotency_idx").on(t.appId, t.idempotencyKey),
    // (created_at, id) is the cursor of the admin message list.
    index("messages_created_id_idx").on(t.createdAt, t.id),
    index("messages_app_created_idx").on(t.appId, t.createdAt),
    index("messages_status_created_idx").on(t.status, t.createdAt),
    index("messages_phone_created_idx").on(t.toPhone, t.createdAt),
    index("messages_email_created_idx").on(t.toEmail, t.createdAt),
    index("messages_user_created_idx").on(t.toUser, t.createdAt),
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
    channel: text("channel", { enum: ["whatsapp", "sms", "email", "push"] }).notNull(),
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
    /** Cost of this delivery in cost_currency, recorded when it was sent and updated from provider reports. */
    costAmount: numeric("cost_amount", { precision: 14, scale: 6, mode: "number" }),
    costCurrency: text("cost_currency"),
    /** "provider" when the provider reported the cost (or that it is free), "estimated" from the rate table. */
    costSource: text("cost_source", { enum: ["provider", "estimated"] }),
    /** Billed units: SMS segments, WhatsApp messages/conversations, emails. */
    units: integer("units"),
    /** How the cost was worked out (encoding, Meta category, free tier, rate used). */
    costDetail: jsonb("cost_detail").$type<CostDetail>(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("deliveries_message_idx").on(t.messageId),
    // Calendar-month email counts (free tier) and cost recalculation.
    index("deliveries_channel_sent_idx").on(t.channel, t.sentAt),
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

/**
 * Recipients who must not be messaged. Scoped by app (null = every app) and channel (null = every channel the
 * address can get: WhatsApp and SMS for a phone, email for an address). Email opt-outs are stored with channel null.
 */
export const optOuts = pgTable(
  "opt_outs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    kind: text("kind", { enum: ["phone", "email"] }).notNull(),
    value: text("value").notNull(),
    appId: text("app_id").references(() => apps.id, { onDelete: "cascade" }),
    channel: text("channel", { enum: ["whatsapp", "sms", "email"] }),
    reason: text("reason"),
    /** Who added it: an admin (UI, admin API, MCP) or the app itself (POST /v1/opt-outs). */
    source: text("source", { enum: ["admin", "app"] }).notNull().default("admin"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("opt_outs_scope_unique").on(t.kind, t.value, t.appId, t.channel).nullsNotDistinct(),
    index("opt_outs_app_idx").on(t.appId, t.createdAt),
  ],
);

/** Cached "is this number on WhatsApp" lookups (auto routing). Not people: those are `contacts`. */
export const whatsappContacts = pgTable("whatsapp_contacts", {
  phone: text("phone").primaryKey(),
  onWhatsapp: boolean("on_whatsapp").notNull(),
  provider: text("provider").notNull(),
  checkedAt: timestamp("checked_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * The admin's address book: people with a name, a phone number and/or an email address (both normalised, each
 * unique), organisation, notes and an optional Entra object id (`to.user`). Matched to messages, opt-outs and WhatsApp lookups by phone and email.
 */
export const contacts = pgTable(
  "contacts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Null only for contacts carried over from the old WhatsApp-confirmed list. */
    name: text("name"),
    phone: text("phone").unique("contacts_phone_unique"),
    email: text("email").unique("contacts_email_unique"),
    organisation: text("organisation"),
    notes: text("notes"),
    /**
     * Microsoft Entra ID object id (a GUID, lower case) of the person, unique. Lets apps address the person with
     * `to.user` instead of a phone number or email address.
     */
    entraOid: text("entra_oid").unique("contacts_entra_oid_unique"),
    /**
     * Set by hand by an admin (never automatically) for a number known to get WhatsApp messages although its phone
     * sends no delivery receipts: the timed missing-receipt SMS fallback is skipped for it. A failed WhatsApp send,
     * or a number not on WhatsApp, still falls back to SMS.
     */
    whatsappConfirmed: boolean("whatsapp_confirmed").notNull().default(false),
    /** Admin who last ticked or unticked `whatsapp_confirmed` (name or subject), and when. */
    whatsappConfirmedBy: text("whatsapp_confirmed_by"),
    whatsappConfirmedAt: timestamp("whatsapp_confirmed_at", { withTimezone: true }),
    createdBy: text("created_by"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check("contacts_phone_or_email", sql`${t.phone} is not null or ${t.email} is not null`),
    index("contacts_name_idx").on(t.name),
  ],
);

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

/**
 * Small runtime settings changed from the admin UI: `cost_rates` (overrides of the COST_* env defaults) and
 * `sms_balance` (last balance read from the SMS provider by the hourly check).
 */
export const settings = pgTable("settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").$type<Record<string, unknown>>().notNull(),
  updatedBy: text("updated_by"),
  updatedAt: updatedAt(),
});

/**
 * SMS provider balance over time, one row per hourly check, kept 90 days. The provider account can be shared with
 * other systems, so the drop of this balance (not RelayBoss's own sends) gives the real burn rate and days left.
 */
export const smsBalanceSamples = pgTable(
  "sms_balance_samples",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    provider: text("provider").notNull(),
    /** Credits or money, as MSGOWL_BALANCE_UNIT says. */
    balance: doublePrecision("balance").notNull(),
    checkedAt: timestamp("checked_at", { withTimezone: true }).notNull(),
  },
  (t) => [index("sms_balance_samples_checked_idx").on(t.checkedAt)],
);

/**
 * Status webhook deliveries to apps: one row per event, updated on every attempt (shown in the admin app detail).
 * An app's webhook failing is the app's problem, so it is recorded here, not reported as a RelayBoss error.
 */
export const webhookDeliveries = pgTable(
  "webhook_deliveries",
  {
    eventId: text("event_id").primaryKey(),
    appId: text("app_id")
      .notNull()
      .references(() => apps.id, { onDelete: "cascade" }),
    eventType: text("event_type").notNull(),
    messageId: uuid("message_id").notNull(),
    url: text("url").notNull(),
    status: text("status", { enum: ["retrying", "delivered", "failed"] }).notNull(),
    attempts: integer("attempts").notNull().default(0),
    /** HTTP status of the last attempt; null for network errors. */
    lastStatusCode: integer("last_status_code"),
    /** Last failure, e.g. "HTTP 404" or "connect timeout". Null once delivered. */
    lastError: text("last_error"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("webhook_deliveries_app_idx").on(t.appId, t.createdAt)],
);

/** Per-app webhook health: when it started failing and whether operators were alerted (once per incident). */
export const appWebhookHealth = pgTable("app_webhook_health", {
  appId: text("app_id")
    .primaryKey()
    .references(() => apps.id, { onDelete: "cascade" }),
  failingSince: timestamp("failing_since", { withTimezone: true }),
  alertedAt: timestamp("alerted_at", { withTimezone: true }),
  lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
});

/**
 * Push devices (browser push subscriptions) of people, keyed by Entra object id (lower case). Registered and removed
 * by the app that owns the service worker (POST/DELETE /v1/devices); a push to `to.user` goes to all of the person's
 * devices. Removed when the push service says the subscription is gone (404/410).
 */
export const pushDevices = pgTable(
  "push_devices",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Entra object id of the person (lower-case GUID). */
    userOid: text("user_oid").notNull(),
    /** App that registered (or last refreshed) the device. */
    appId: text("app_id")
      .notNull()
      .references(() => apps.id, { onDelete: "cascade" }),
    /** Push service URL of the subscription; unique (one browser profile = one endpoint). */
    endpoint: text("endpoint").notNull(),
    /** Subscription keys (base64url): the browser's P-256 public key and the auth secret. */
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    /** Shown to the person, e.g. "Chrome on Android". */
    label: text("label"),
    userAgent: text("user_agent"),
    createdAt: createdAt(),
    /** Last register/refresh by the app. */
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
    /** Last push the push service accepted for it. */
    lastPushedAt: timestamp("last_pushed_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("push_devices_endpoint_idx").on(t.endpoint), index("push_devices_user_idx").on(t.userOid, t.lastSeenAt)],
);

/**
 * A person's notification inbox: one item per notification (POST /v1/notifications), shown by the front app.
 * `title` and `text` are cleared by the retention job (MESSAGE_CONTENT_RETENTION_DAYS); the item itself stays.
 */
export const inboxItems = pgTable(
  "inbox_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Entra object id of the person (lower-case GUID). */
    userOid: text("user_oid").notNull(),
    /** Sending app. */
    appId: text("app_id")
      .notNull()
      .references(() => apps.id, { onDelete: "cascade" }),
    /** The notification: the message that carries its push (and, for approvals, WhatsApp) deliveries. */
    messageId: uuid("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    /** The app's event name, e.g. ticket_updated. */
    kind: text("kind").notNull(),
    /** Someone is waiting for this person (WhatsApp and push urgency high). */
    approval: boolean("approval").notNull().default(false),
    title: text("title"),
    text: text("text"),
    link: text("link"),
    /** Push tag: newer notifications of the same group replace older ones on the device. */
    groupKey: text("group_key"),
    /** The push shows only "New item in <app>"; title and text are only in the inbox. */
    sensitive: boolean("sensitive").notNull().default(false),
    createdAt: createdAt(),
    readAt: timestamp("read_at", { withTimezone: true }),
    /** Set when the retention job cleared title and text. */
    redactedAt: timestamp("redacted_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("inbox_items_message_idx").on(t.messageId),
    // (created_at, id) newest first is the cursor of the inbox list.
    index("inbox_items_user_created_idx").on(t.userOid, t.createdAt, t.id),
    index("inbox_items_user_unread_idx")
      .on(t.userOid, t.appId)
      .where(sql`${t.readAt} is null`),
    index("inbox_items_redact_idx")
      .on(t.createdAt)
      .where(sql`${t.redactedAt} is null`),
  ],
);
