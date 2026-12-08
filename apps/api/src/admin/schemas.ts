import { z } from "@hono/zod-openapi";
import { CHANNELS, DELIVERY_STATUSES, MESSAGE_STATUSES } from "@relayboss/shared";

/** Schemas of the admin read API (message log and analytics). Shared by the routes, services and MCP tools. */

/**
 * Status shown on a channel badge: a delivery status, with "pending" shown as "queued" and a WhatsApp
 * delivery that an SMS fallback took over shown as "fallback".
 */
export const DISPLAY_STATUSES = ["queued", "sent", "delivered", "read", "failed", "fallback", "skipped", "cancelled"] as const;
export type DisplayStatus = (typeof DISPLAY_STATUSES)[number];

const isoDate = z.iso.datetime({ offset: true });

export const MessageListQuery = z.object({
  app: z.string().max(32).optional().openapi({ description: "App id" }),
  channel: z.enum(CHANNELS).optional().openapi({ description: "Only messages with a delivery on this channel" }),
  status: z.enum(MESSAGE_STATUSES).optional().openapi({ description: "Message status" }),
  delivery_status: z
    .enum(DISPLAY_STATUSES)
    .optional()
    .openapi({ description: "Only messages with a delivery in this state (combined with channel when both are given)" }),
  search: z.string().trim().min(2).max(200).optional().openapi({ description: "Words in the subject or text (case-insensitive substring)" }),
  from: isoDate.optional().openapi({ description: "Created at or after" }),
  to: isoDate.optional().openapi({ description: "Created before" }),
  q: z
    .string()
    .trim()
    .max(200)
    .optional()
    .openapi({ description: "Message id, phone number, email address or idempotency key (exact match)" }),
  cursor: z.string().max(200).optional().openapi({ description: "next_cursor of the previous page" }),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type MessageListInput = z.output<typeof MessageListQuery>;

export const SendersSchema = z
  .object({
    email: z
      .object({ address: z.string(), name: z.string().nullable().optional(), replyTo: z.string().nullable().optional() })
      .optional(),
    sms: z.string().optional(),
    whatsapp: z.string().optional(),
  })
  .openapi({ description: "Senders resolved when the message was accepted; missing entries used the global defaults" });

export const ChannelBadgeSchema = z.object({
  delivery_id: z.string(),
  channel: z.enum(CHANNELS),
  status: z.enum(DISPLAY_STATUSES),
});

export const MessageListItemSchema = z
  .object({
    id: z.string(),
    created_at: z.string(),
    app: z.string(),
    subject: z.string().nullable().openapi({ description: "Email subject, else the start of the text (null once redacted)" }),
    status: z.enum(MESSAGE_STATUSES),
    to_phone: z.string().nullable(),
    to_email: z.string().nullable(),
    senders: SendersSchema,
    channels: z.array(ChannelBadgeSchema),
  })
  .openapi("AdminMessageListItem");

export const MessageListSchema = z
  .object({ items: z.array(MessageListItemSchema), next_cursor: z.string().nullable() })
  .openapi("AdminMessageList");
export type MessageList = z.output<typeof MessageListSchema>;

export const SentContentSchema = z
  .object({
    to: z.string(),
    from: z.string().nullable(),
    from_name: z.string().nullable(),
    reply_to: z.string().nullable(),
    subject: z.string().nullable(),
    text: z.string().nullable(),
    html: z.string().nullable(),
    whatsapp_template: z.object({ name: z.string(), language: z.string(), params: z.array(z.string()) }).nullable(),
    redacted: z.boolean(),
  })
  .openapi("SentContent", { description: "The content as handed to the provider" });

export const DeliveryDetailSchema = z.object({
  id: z.string(),
  channel: z.enum(CHANNELS),
  status: z.enum(DELIVERY_STATUSES),
  display_status: z.enum(DISPLAY_STATUSES),
  provider: z.string().nullable(),
  provider_message_id: z.string().nullable(),
  reason: z.string().nullable(),
  error: z.string().nullable(),
  error_code: z.string().nullable().openapi({ description: "Normalized delivery error code (docs/errors.md)" }),
  attempts: z.number(),
  fallback_for: z.string().nullable().openapi({ description: "Id of the WhatsApp delivery this SMS replaced" }),
  superseded_by: z.string().nullable().openapi({ description: "Id of the SMS delivery that replaced this one" }),
  created_at: z.string(),
  updated_at: z.string(),
  sent_at: z.string().nullable(),
  delivered_at: z.string().nullable(),
  content: SentContentSchema.nullable(),
  provider_response: z.record(z.string(), z.unknown()).nullable(),
});

export const MessageDetailSchema = z
  .object({
    id: z.string(),
    app: z.string(),
    content: z
      .object({
        subject: z.string().nullable().optional(),
        text: z.string(),
        html: z.string().nullable().optional(),
        markdown: z.string().nullable().optional(),
        sms: z.string().nullable().optional(),
        whatsapp: z.string().nullable().optional(),
        whatsapp_meta: z
          .object({ template: z.record(z.string(), z.unknown()).optional() })
          .nullable()
          .optional()
          .openapi({ description: "The app's Meta Cloud API payload (whatsapp.meta), as given" }),
      })
      .nullable()
      .openapi({ description: "The content the app sent (HTML sanitized); null when redacted" }),
    status: z.enum(MESSAGE_STATUSES),
    created_at: z.string(),
    updated_at: z.string(),
    to_phone: z.string().nullable(),
    to_email: z.string().nullable(),
    requested_channels: z.union([z.literal("auto"), z.array(z.string())]),
    sms_fallback: z.boolean(),
    senders: SendersSchema,
    redacted: z.boolean(),
    redacted_at: z.string().nullable(),
    idempotency_key: z.string().nullable(),
    api_key: z.object({ id: z.string(), name: z.string(), prefix: z.string() }).nullable(),
    admin_token: z.object({ id: z.string(), name: z.string(), prefix: z.string() }).nullable(),
    attachments: z.array(
      z.object({
        id: z.string(),
        filename: z.string(),
        content_type: z.string(),
        size: z.number(),
        sha256: z.string(),
        available: z.boolean().openapi({ description: "False once the file passed ATTACHMENT_RETENTION_DAYS" }),
      }),
    ),
    deliveries: z.array(DeliveryDetailSchema),
    events: z.array(
      z.object({
        id: z.number(),
        delivery_id: z.string(),
        channel: z.enum(CHANNELS).nullable(),
        status: z.string(),
        detail: z.record(z.string(), z.unknown()).nullable(),
        at: z.string(),
      }),
    ),
  })
  .openapi("AdminMessageDetail");
export type MessageDetail = z.output<typeof MessageDetailSchema>;

export const AnalyticsQuery = z.object({
  from: isoDate.optional().openapi({ description: "Start (inclusive). Default: 30 days before `to`" }),
  to: isoDate.optional().openapi({ description: "End (exclusive). Default: now" }),
  app: z.string().max(32).optional().openapi({ description: "App id" }),
  tz: z
    .string()
    .max(64)
    .optional()
    .openapi({ description: "IANA time zone for the time buckets, e.g. Indian/Maldives. Default UTC" }),
});
export type AnalyticsInput = z.output<typeof AnalyticsQuery>;

export const VolumeSchema = z
  .object({
    from: z.string(),
    to: z.string(),
    tz: z.string(),
    bucket: z.enum(["hour", "day"]),
    points: z.array(z.object({ t: z.string(), whatsapp: z.number(), sms: z.number(), email: z.number(), total: z.number() })),
  })
  .openapi("AnalyticsVolume", { description: "Deliveries per time bucket, by channel (skipped deliveries not counted)" });
export type Volume = z.output<typeof VolumeSchema>;

export const ChannelStatsSchema = z
  .object({
    from: z.string(),
    to: z.string(),
    channels: z.array(
      z.object({
        channel: z.enum(CHANNELS),
        total: z.number().openapi({ description: "Deliveries attempted (skipped and cancelled not counted)" }),
        delivered: z.number().openapi({ description: "Delivered or read" }),
        read: z.number(),
        failed: z.number(),
        in_flight: z.number(),
        skipped: z.number(),
        fallback: z.number().openapi({ description: "WhatsApp deliveries an SMS fallback took over" }),
        delivery_rate: z.number().nullable(),
        failure_rate: z.number().nullable(),
        fallback_rate: z.number().nullable(),
        median_seconds_to_deliver: z.number().nullable(),
        p90_seconds_to_deliver: z.number().nullable(),
      }),
    ),
  })
  .openapi("AnalyticsChannels");
export type ChannelStats = z.output<typeof ChannelStatsSchema>;

const countsSchema = { total: z.number(), delivered: z.number(), partial: z.number(), failed: z.number() };

export const BreakdownSchema = z
  .object({
    from: z.string(),
    to: z.string(),
    totals: z.object({ ...countsSchema, in_flight: z.number() }),
    apps: z.array(z.object({ app: z.string(), ...countsSchema })),
    failures: z.array(z.object({ channel: z.enum(CHANNELS), reason: z.string(), count: z.number() })),
  })
  .openapi("AnalyticsBreakdown", { description: "Message totals, top apps, and failures by reason" });
export type Breakdown = z.output<typeof BreakdownSchema>;
