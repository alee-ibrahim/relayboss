import { z } from "@hono/zod-openapi";
import { ADDRESS_CHANNELS, CHANNELS, DELIVERY_STATUSES, MESSAGE_STATUSES } from "@relayboss/shared";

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

export const ContactRefSchema = z
  .object({ id: z.string(), name: z.string().nullable() })
  .nullable()
  .openapi("AdminContactRef", { description: "The contact with this recipient's email address, phone number or Entra object id (to.user), if any" });

export const MessageListItemSchema = z
  .object({
    id: z.string(),
    created_at: z.string(),
    app: z.string(),
    subject: z.string().nullable().openapi({ description: "Email subject, else the start of the text (null once redacted)" }),
    status: z.enum(MESSAGE_STATUSES),
    to_phone: z.string().nullable(),
    to_email: z.string().nullable(),
    to_user: z.string().nullable().openapi({ description: "Entra object id the app addressed (to.user), if any" }),
    contact: ContactRefSchema,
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

export const DeliveryCostSchema = z
  .object({
    amount: z.number(),
    currency: z.string(),
    source: z.enum(["provider", "estimated"]).openapi({ description: "provider = reported by the provider; estimated = from the rate table" }),
    units: z.number().openapi({ description: "SMS segments, WhatsApp billed messages, emails" }),
    detail: z
      .record(z.string(), z.unknown())
      .openapi({ description: "How it was worked out: encoding, Meta category/billable, rate, email month_index/free_tier" }),
    display_amount: z.number().nullable(),
    display_currency: z.string().nullable(),
  })
  .openapi("DeliveryCost");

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
  cost: DeliveryCostSchema.nullable().openapi({ description: "Cost of this delivery; null when it was never sent" }),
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
    to_user: z.string().nullable().openapi({ description: "Entra object id the app addressed (to.user), if any" }),
    contact: ContactRefSchema,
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
    .openapi({ description: "IANA time zone for the time buckets, e.g. Asia/Karachi. Default UTC" }),
});
export type AnalyticsInput = z.output<typeof AnalyticsQuery>;

export const VolumeSchema = z
  .object({
    from: z.string(),
    to: z.string(),
    tz: z.string(),
    bucket: z.enum(["hour", "day"]),
    points: z.array(z.object({ t: z.string(), whatsapp: z.number(), sms: z.number(), email: z.number(), push: z.number(), total: z.number() })),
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
        accepted: z.number().openapi({ description: "Sent: accepted by the provider, no delivery receipt yet" }),
        settled: z.number().openapi({ description: "Sent, delivered, read or failed: the base of the rates" }),
        failed: z.number(),
        in_flight: z.number(),
        skipped: z.number(),
        fallback: z.number().openapi({ description: "WhatsApp deliveries an SMS fallback took over" }),
        delivery_rate: z.number().nullable().openapi({ description: "(delivered + read) / settled" }),
        accepted_rate: z.number().nullable().openapi({ description: "(delivered + read + sent) / settled" }),
        failure_rate: z.number().nullable().openapi({ description: "failed / settled" }),
        fallback_rate: z.number().nullable(),
        median_seconds_to_deliver: z.number().nullable(),
        p90_seconds_to_deliver: z.number().nullable(),
      }),
    ),
  })
  .openapi("AnalyticsChannels");
export type ChannelStats = z.output<typeof ChannelStatsSchema>;

const countsSchema = {
  total: z.number(),
  delivered: z.number(),
  sent: z.number().openapi({ description: "Messages every delivery of which was accepted, not all confirmed delivered" }),
  partial: z.number(),
  failed: z.number(),
};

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

// --- Cost ---------------------------------------------------------------------------------------------------------

const currencyCode = z
  .string()
  .regex(/^[A-Z]{3}$/, "a 3-letter currency code such as MVR or USD")
  .openapi({ example: "MVR" });
const price = z.number().nonnegative().max(1_000_000);

export const CostRatesSchema = z
  .object({
    display_currency: currencyCode.openapi({ description: "Currency analytics are shown in" }),
    fx: z
      .record(currencyCode, z.number().positive().max(1_000_000))
      .openapi({ description: "Display-currency units per 1 unit of each other currency, e.g. { \"USD\": 15.42 }" }),
    sms: z.object({ per_segment: price, currency: currencyCode }).openapi({ description: "SMS (MsgOwl): price per segment" }),
    whatsapp_evolution: z
      .object({ per_message: price, currency: currencyCode })
      .openapi({ description: "WhatsApp through Evolution: normally 0 (no per-message charge)" }),
    whatsapp_meta: z
      .object({ marketing: price, utility: price, authentication: price, service: price, currency: currencyCode })
      .openapi({ description: "WhatsApp through Meta: price per billable message by pricing category" }),
    email: z
      .object({ per_1000: price, free_per_month: z.number().int().nonnegative().max(100_000_000), currency: currencyCode })
      .openapi({ description: "Email (Cloudflare): price per 1,000 after the free emails of each calendar month (UTC)" }),
  })
  .openapi("CostRates");
export type CostRates = z.output<typeof CostRatesSchema>;

export const CostRatesViewSchema = z
  .object({
    rates: CostRatesSchema.openapi({ description: "Rates in effect" }),
    defaults: CostRatesSchema.openapi({ description: "Rates from the environment (COST_*)" }),
    source: z.enum(["env", "settings"]).openapi({ description: "settings = an admin changed the rates in the UI" }),
    updated_at: z.string().nullable(),
    updated_by: z.string().nullable(),
  })
  .openapi("CostRatesView");
export type CostRatesView = z.output<typeof CostRatesViewSchema>;

export const RecalculateInput = z
  .object({
    from: isoDate.optional().openapi({ description: "Recalculate deliveries sent from this calendar month (UTC). Default: all" }),
    to: isoDate.optional().openapi({ description: "Up to (exclusive). Default: now" }),
  })
  .openapi("CostRecalculateInput");

export const RecalculateResultSchema = z
  .object({
    updated: z.number().openapi({ description: "Deliveries whose estimated cost was rewritten" }),
    filled: z.number().openapi({ description: "Sent deliveries without a cost that got one" }),
    provider_kept: z.number().openapi({ description: "Provider-reported costs left as they are" }),
    from: z.string().nullable(),
    to: z.string(),
  })
  .openapi("CostRecalculateResult");

const money = z.number().openapi({ description: "In display_currency" });

export const CostSummarySchema = z
  .object({
    from: z.string(),
    to: z.string(),
    tz: z.string(),
    bucket: z.enum(["hour", "day"]),
    display_currency: z.string(),
    points: z.array(z.object({ t: z.string(), whatsapp: money, sms: money, email: money, total: money })),
    totals: z.object({
      cost: money,
      estimated_cost: money.openapi({ description: "Part of cost that is estimated from the rate table" }),
      messages: z.number(),
      delivered_messages: z.number(),
      cost_per_message: money.nullable(),
      cost_per_delivered_message: money.nullable(),
    }),
    channels: z.array(
      z.object({
        channel: z.enum(CHANNELS),
        cost: money,
        units: z.number().openapi({ description: "SMS segments, WhatsApp billed messages, emails" }),
        deliveries: z.number().openapi({ description: "Deliveries with a recorded cost" }),
        cost_per_delivery: money.nullable(),
      }),
    ),
    apps: z.array(z.object({ app: z.string(), cost: money, units: z.number(), deliveries: z.number() })),
    senders: z.array(
      z.object({
        channel: z.enum(CHANNELS),
        sender: z.string().openapi({ description: "Sender ID, from-address or WhatsApp instance; \"default\" = the global one" }),
        cost: money,
        units: z.number(),
        deliveries: z.number(),
      }),
    ),
    month: z
      .object({
        month: z.string().openapi({ description: "YYYY-MM in tz" }),
        month_to_date: money,
        previous_month: money,
        projected: money.openapi({ description: "Month-to-date cost extended to the end of the month at the current pace" }),
        days_elapsed: z.number(),
        days_in_month: z.number(),
      })
      .openapi({ description: "Current calendar month in tz (ignores from/to; honours app)" }),
    sms_balance: z
      .object({
        provider: z.string(),
        unit: z.enum(["credits", "currency"]).openapi({ description: "What balance is: SMS credits left (MSGOWL_BALANCE_UNIT=credits) or money in currency" }),
        balance: z.number().openapi({ description: "SMS credits left, or money in currency when unit is currency" }),
        currency: z.string().openapi({ description: "The SMS rate currency (daily_spend, estimated_value)" }),
        checked_at: z.string(),
        daily_credits: z.number().nullable().openapi({ description: "Average SMS credits (segments) used per day over the last 7 days, all apps" }),
        credits_by_day: z
          .array(z.object({ day: z.string().openapi({ description: "YYYY-MM-DD in tz" }), credits: z.number() }))
          .openapi({ description: "SMS credits (segments) used on each of the last 7 days in tz, all apps" }),
        daily_spend: z.number().nullable().openapi({
          description: "Average SMS cost per day over the last 7 days in currency (credits: daily_credits x per-segment rate, estimated)",
        }),
        days_left: z.number().nullable().openapi({
          description:
            "balance / account_daily_burn when there is balance history (days_left_basis=account), else balance / RelayBoss's own " +
            "daily use, daily_credits or daily_spend (days_left_basis=relayboss)",
        }),
        days_left_basis: z.enum(["account", "relayboss"]).nullable().openapi({ description: "What days_left is based on; null when nothing is used" }),
        estimated_value: z.number().nullable().openapi({ description: "Credits: balance x per-segment rate in currency (estimated). Null for currency." }),
        account_daily_burn: z.number().nullable().openapi({
          description:
            "Balance used per day by every system sharing the provider account (in unit): 7-day linear trend of the balance's drops, " +
            "top-ups left out. Null until there are 6 hours of samples.",
        }),
        account_days_left: z.number().nullable().openapi({ description: "balance / account_daily_burn" }),
        relayboss_daily: z.number().nullable().openapi({ description: "RelayBoss's own use per day in unit: daily_credits (credits) or daily_spend (currency)" }),
        relayboss_share: z.number().nullable().openapi({ description: "relayboss_daily / account_daily_burn, 0-1" }),
        alert_days: z.number().openapi({ description: "SMS_BALANCE_ALERT_DAYS: operators are alerted when account_days_left is below this (0 = off)" }),
        history: z
          .array(z.object({ t: z.string().openapi({ description: "Check time (ISO 8601)" }), balance: z.number() }))
          .openapi({ description: "Balance at each hourly check over the last 30 days, oldest first" }),
      })
      .nullable()
      .openapi({ description: "Last SMS provider balance (hourly check), its history and how long it lasts at the account's burn rate" }),
    unconverted: z
      .array(z.object({ currency: z.string(), amount: z.number() }))
      .openapi({ description: "Costs in currencies without an FX rate to display_currency (left out of the totals)" }),
  })
  .openapi("AnalyticsCost");
export type CostSummary = z.output<typeof CostSummarySchema>;

export const CostExportQuery = z.object({
  month: z
    .string()
    .regex(/^\d{4}-(0[1-9]|1[0-2])$/, "YYYY-MM")
    .optional()
    .openapi({ description: "Calendar month (YYYY-MM). Default: the previous month" }),
  tz: z.string().max(64).optional().openapi({ description: "IANA time zone the month is taken in. Default UTC" }),
});

const boolParam = z
  .enum(["true", "false"])
  .transform((v) => v === "true")
  .optional();

export const ContactListQuery = z.object({
  q: z
    .string()
    .trim()
    .max(200)
    .optional()
    .openapi({
      description: "Name, organisation, email address or Entra object id (substring, any case), or digits anywhere in the phone number",
    }),
  whatsapp_confirmed: boolParam.openapi({ description: "Only contacts an admin marked WhatsApp confirmed (true) or not (false)" }),
  on_whatsapp: boolParam.openapi({ description: "Only contacts whose number the last lookup found on WhatsApp (true) or not (false)" }),
  entra_oid: z.string().trim().max(64).optional().openapi({ description: "Only the contact with this Entra object id (any case)" }),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});

export const ContactSchema = z
  .object({
    id: z.string(),
    name: z.string().nullable().openapi({ description: "Null only for numbers carried over from the old WhatsApp-confirmed list" }),
    phone: z.string().nullable().openapi({ description: "Phone number, normalised: digits with country code" }),
    email: z.string().nullable().openapi({ description: "Email address, lower case" }),
    organisation: z.string().nullable(),
    notes: z.string().nullable(),
    entra_oid: z.string().nullable().openapi({
      description: "Microsoft Entra ID object id of the person (lower case GUID); apps can send to it with to.user",
    }),
    whatsapp: z
      .object({
        on_whatsapp: z.boolean().openapi({ description: "Last WhatsApp lookup result" }),
        provider: z.string().openapi({ description: "WhatsApp provider that did the lookup" }),
        checked_at: z.string().openapi({ description: "When the number was last looked up" }),
      })
      .nullable()
      .openapi({ description: "Last WhatsApp lookup of the phone number (auto routing); null when never looked up" }),
    whatsapp_confirmed: z.boolean().openapi({
      description:
        "Set by hand by an admin: the number gets WhatsApp messages though its phone sends no delivery receipts, so the " +
        "missing-receipt SMS fallback is skipped. A failed WhatsApp send still falls back to SMS. Never set automatically.",
    }),
    whatsapp_confirmed_by: z.string().nullable().openapi({ description: "Admin who last changed whatsapp_confirmed" }),
    whatsapp_confirmed_at: z.string().nullable().openapi({ description: "When whatsapp_confirmed last changed" }),
    created_by: z.string().nullable(),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .openapi("Contact");

export const ContactListSchema = z.object({ items: z.array(ContactSchema) }).openapi("ContactList");

export const ContactOptOutSchema = z.object({
  id: z.string(),
  kind: z.enum(["phone", "email"]),
  value: z.string(),
  app: z.string().nullable().openapi({ description: "App it applies to; null = every app" }),
  channel: z.enum(ADDRESS_CHANNELS).nullable().openapi({ description: "Channel it applies to; null = every channel the address can get" }),
  reason: z.string().nullable(),
  source: z.enum(["admin", "app"]),
  created_at: z.string(),
});

export const OptOutListQuery = z.object({
  app: z.string().max(32).optional().openapi({ description: "Only this app's opt-outs" }),
  global: z.enum(["true", "false"]).optional().openapi({ description: "true: only opt-outs for every app" }),
  channel: z.enum(ADDRESS_CHANNELS).optional().openapi({ description: "Only opt-outs that block this channel" }),
  kind: z.enum(["phone", "email"]).optional(),
  q: z
    .string()
    .trim()
    .max(200)
    .optional()
    .openapi({ description: "Number or address (substring), the contact's name (any case), or digits of the number (spaces and + ignored)" }),
});

export const AdminOptOutSchema = ContactOptOutSchema.extend({
  app_name: z.string().nullable().openapi({ description: "Display name of the app; null for every-app opt-outs" }),
  contact: z
    .object({ id: z.string(), name: z.string().nullable(), organisation: z.string().nullable() })
    .nullable()
    .openapi({ description: "The contact with this phone number or email address, if any" }),
}).openapi("AdminOptOut");

export const OptOutListSchema = z.object({ items: z.array(AdminOptOutSchema) }).openapi("AdminOptOutList");

export const ContactDetailSchema = ContactSchema.extend({
  opt_outs: z.array(ContactOptOutSchema).openapi({ description: "Opt-outs of the contact's phone number and email address, every scope" }),
  recent_messages: z
    .array(MessageListItemSchema)
    .openapi({ description: "The latest 10 messages to the phone number, the email address or the Entra object id (to.user)" }),
}).openapi("ContactDetail");

const text = (max: number) => z.string().trim().max(max).nullable().optional();

export const ContactCreateInput = z
  .object({
    name: z.string().trim().min(1).max(200),
    phone: text(32).openapi({ description: "Normalised (country code added to local numbers). Give a phone, an email or both." }),
    email: text(254),
    organisation: text(200),
    notes: text(2000),
    entra_oid: text(64).openapi({ description: "Entra object id (a GUID; stored lower case, unique). Lets apps send with to.user." }),
    whatsapp_confirmed: z.boolean().optional().openapi({ description: "Tick WhatsApp confirmed (needs a phone number)" }),
  })
  .openapi("ContactCreate");

export const ContactUpdateInput = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    phone: text(32).openapi({ description: "null or \"\" clears it. A new or cleared number unticks WhatsApp confirmed unless this request ticks it." }),
    email: text(254),
    organisation: text(200),
    notes: text(2000),
    entra_oid: text(64).openapi({ description: "Entra object id (a GUID); null or \"\" clears it" }),
    whatsapp_confirmed: z.boolean().optional().openapi({
      description: "Tick or untick WhatsApp confirmed: no missing-receipt backup SMS for WhatsApp messages the server accepted (also those already waiting)",
    }),
  })
  .openapi("ContactUpdate");

export const ContactConfirmInput = z
  .object({ confirmed: z.boolean().openapi({ description: "Tick (true) or untick (false) WhatsApp confirmed" }) })
  .openapi("WhatsAppContactConfirmInput");

export const AdminPushDeviceSchema = z
  .object({
    id: z.string(),
    user: z.string().openapi({ description: "Entra object id of the person (lower case)" }),
    app: z.string().openapi({ description: "App that registered (or last refreshed) the device" }),
    label: z.string().nullable().openapi({ description: 'Shown to the person, e.g. "Chrome on Android"' }),
    user_agent: z.string().nullable(),
    push_service: z.string().openapi({ description: "Host of the push service; the endpoint itself is never returned" }),
    created_at: z.string(),
    last_seen_at: z.string().openapi({ description: "Last register/refresh by the app" }),
    last_pushed_at: z.string().nullable().openapi({ description: "Last push the push service accepted" }),
  })
  .openapi("AdminPushDevice", { description: "A browser or installed web app of the person that receives push notifications" });

export const AdminPushDeviceListSchema = z
  .object({ items: z.array(AdminPushDeviceSchema).openapi({ description: "Most recently seen first; empty when the contact has no Entra object id" }) })
  .openapi("AdminPushDeviceList");

export const AdminInboxItemSchema = z
  .object({
    id: z.string(),
    notification: z.string().openapi({ description: "Id of the notification (a message in the message log)" }),
    app: z.string(),
    app_name: z.string(),
    kind: z.string().openapi({ description: "The app's event name" }),
    approval: z.boolean().openapi({ description: "Someone is waiting for this person" }),
    title: z.string().nullable().openapi({ description: "Null after the content retention period" }),
    text: z.string().nullable().openapi({ description: "Null after the content retention period" }),
    link: z.string().nullable(),
    group: z.string().nullable(),
    created_at: z.string(),
    read_at: z.string().nullable(),
  })
  .openapi("AdminInboxItem");

export const AdminInboxQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().max(200).optional().openapi({ description: "next_cursor of the previous page" }),
});

export const AdminInboxSchema = z
  .object({
    items: z.array(AdminInboxItemSchema).openapi({ description: "Newest first; empty when the contact has no Entra object id" }),
    unread_count: z.number(),
    next_cursor: z.string().nullable(),
  })
  .openapi("AdminInbox");
