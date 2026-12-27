import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { DELIVERY_ERROR_CODES } from "@relayboss/providers";
import { ADDRESS_CHANNELS, CHANNELS, PUBLIC_STATUSES } from "@relayboss/shared";
import type { MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { Deps } from "../deps";
import { appAuth, requireApiScope, type AppEnv } from "../lib/auth";
import { ApiError, ERROR_DOCS_URL, validationError } from "../lib/errors";
import { fetchAttachment, parseAllowedHosts, UrlFetchError } from "../lib/fetch-url";
import { problemResponse } from "../lib/problem-schema";
import { zodHook } from "../lib/validate";
import { storeAttachment } from "../services/attachments";
import { ENTRA_OID } from "../services/contacts";
import { listDevices, registerDevice, removeDevice, removeDeviceByEndpoint } from "../services/push";
import { addOptOut, listOptOuts, normaliseOptOut, removeOptOutById } from "../services/opt-outs";
import { createMessage, getMessage, INBOX_EVENTS, viewMessage, WEBHOOK_EVENTS } from "../services/messages";
import { createNotification, getNotification, listInbox, markAllRead, markNotificationGroupRead, markNotificationRead, markRead } from "../services/notifications";

/** JSON bodies of /v1 requests are small; files go through POST /v1/attachments. */
export const JSON_BODY_LIMIT = 1024 * 1024;

/** Header, footer and preheader the app puts around a text/Markdown email. RelayBoss adds none of its own. */
export const EmailLayoutBody = z
  .object({
    header: z
      .object({
        name: z.string().trim().max(100).optional().openapi({ description: "Shown at the top (and as the logo's alt text)" }),
        logoUrl: z
          .url({ protocol: /^https$/, error: "an https:// URL" })
          .max(2_000)
          .optional()
          .openapi({ description: "HTTPS logo, shown instead of the name (at most 160 x 32 px)" }),
        href: z
          .url({ protocol: /^https?$/, error: "an http(s):// URL" })
          .max(2_000)
          .optional()
          .openapi({ description: "Where the name or logo links to" }),
      })
      .nullable()
      .optional()
      .openapi({ description: "Header at the top. Default: none (or the app's default). null removes the app's default." }),
    footer: z
      .string()
      .max(2_000)
      .nullable()
      .optional()
      .openapi({ description: "Footer as Markdown, small and muted below a hairline. Default: none (or the app's default)." }),
    preheader: z.string().trim().max(200).optional().openapi({ description: "Inbox preview line. Default: the first line of text." }),
  })
  .openapi("EmailLayout", {
    description:
      "What goes around a text/Markdown email. RelayBoss adds no header or footer of its own; fields given here " +
      "override the app's default layout (set by an admin) field by field.",
    example: { header: { name: "Example Shop", logoUrl: "https://shop.example.com/logo.png", href: "https://shop.example.com" }, footer: "Example Shop, Male · [Unsubscribe](https://shop.example.com/u)" },
  });

const EmailOptions = z
  .object({
    layout: z
      .union([EmailLayoutBody, z.literal(false)])
      .optional()
      .openapi({
        description:
          "Header/footer/preheader around a `text` or `markdown` body, or `false` for no layout at all: Markdown is sent " +
          "as plain HTML and `text` as a text-only email. (`html` is always relayed unchanged.)",
      }),
  })
  .openapi("EmailOptions", { description: "Email-only options" });

const PushContentBody = z
  .object({
    title: z.string().trim().min(1).max(200).optional().openapi({ description: "Notification title. Default: subject, else the app's name." }),
    text: z.string().trim().min(1).max(1_000).optional().openapi({ description: "Notification body. Default: text." }),
    link: z
      .url({ protocol: /^https?$/, error: "an http(s):// URL" })
      .max(2_000)
      .optional()
      .openapi({ description: "Opened when the person taps the notification" }),
    tag: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .optional()
      .openapi({ description: "Notifications with the same tag replace each other on the device (newest wins), e.g. ticket-42" }),
  })
  .openapi("PushContent", { description: "Push notification fields (push goes to the registered devices of to.user)" });

const ContentBody = z
  .object({
    subject: z.string().min(1).max(300).optional().openapi({ description: "Email subject. Required when the message goes out by email." }),
    text: z
      .string()
      .trim()
      .min(1)
      .max(10_000)
      .openapi({ description: "Plain text: the fallback for every channel, and always the plain-text part of an email" }),
    html: z
      .string()
      .max(200_000)
      .optional()
      .openapi({ description: "Email HTML, relayed as given after sanitizing (scripts, event handlers, forms and javascript: links are removed)" }),
    markdown: z
      .string()
      .max(50_000)
      .optional()
      .openapi({ description: "Email body as Markdown, rendered in the built-in layout (ignored when html is given)" }),
    sms: z.string().min(1).max(2_000).optional().openapi({ description: "SMS text (default: text). Counted against SMS_MAX_SEGMENTS." }),
    whatsapp: z
      .string()
      .min(1)
      .max(4_096)
      .optional()
      .openapi({ description: "WhatsApp text (default: text). WhatsApp formatting (*bold*, _italic_) passes through." }),
    email: EmailOptions.optional(),
    push: PushContentBody.optional(),
  })
  .openapi("MessageContent", {
    description:
      "What to send. `text` is the fallback for every channel. Email: `html` is sent as given (sanitized); otherwise `markdown` " +
      "or `text` is rendered in a clean, unbranded layout (right to left with Thaana fonts for Dhivehi). The app decides " +
      "any header or footer with `email.layout`.",
  });

/**
 * Meta's own template object (Cloud API `template`), checked for shape only and relayed unchanged: RelayBoss does
 * not look the template up or count its parameters; Meta's answer decides.
 */
const MetaTemplateBody = z
  .looseObject({
    name: z.string().min(1).max(512),
    language: z.looseObject({ code: z.string().min(1).max(20) }),
    components: z.array(z.looseObject({ type: z.string().min(1).max(40) })).max(20).optional(),
  })
  .openapi("MetaTemplate", {
    description:
      "A WhatsApp Cloud API template object exactly as Meta defines it (name, language.code, components). Passed through unchanged.",
    example: {
      name: "ticket_updated",
      language: { code: "en" },
      components: [{ type: "body", parameters: [{ type: "text", text: "Alex" }, { type: "text", text: "#1042" }] }],
    },
  });

const WhatsAppBody = z
  .object({
    meta: z
      .object({ template: MetaTemplateBody })
      .optional()
      .openapi({
        description:
          "WhatsApp through Meta: send this approved template instead of the text (needed outside the 24-hour window). " +
          "Ignored by Evolution, which sends the text.",
      }),
  })
  .openapi("WhatsAppOptions", { description: "Provider-specific WhatsApp payloads, relayed as given" });

const SendMessageBody = z
  .object({
    to: z
      .object({
        phone: z.string().min(3).max(32).optional().openapi({ example: "+1 202 555 0101" }),
        email: z.email().optional().openapi({ example: "someone@example.com" }),
        user: z
          .string()
          .regex(ENTRA_OID, { message: "Must be an Entra object id (a GUID)." })
          .optional()
          .openapi({
            description:
              "A person, by Microsoft Entra ID object id. RelayBoss sends to the phone number and email address of the contact " +
              "with this id, and a push notification to every device the person registered (POST /v1/devices). 422 unknown_user " +
              "when there is neither a contact nor a device; phone or email given alongside it take the place of the contact's own.",
            example: "3f1c2b9e-0000-4000-8000-0000000000c1",
          }),
      })
      .refine((t) => t.phone || t.email || t.user, { message: "Give to.phone, to.email or to.user." }),
    content: ContentBody,
    whatsapp: WhatsAppBody.optional(),
    channels: z
      .union([z.literal("auto"), z.array(z.enum(CHANNELS)).min(1).max(4)], {
        error: 'Must be "auto" or a list of channels from: "whatsapp", "sms", "email", "push".',
      })
      .default("auto")
      .openapi({
        description:
          '"auto" picks WhatsApp/SMS/email, plus push for a person (to.user) with registered devices; or force a list such as ["sms"] or ["push"]',
      }),
    attachments: z.array(z.uuid()).max(10).default([]).openapi({ description: "Ids from POST /v1/attachments" }),
    from: z
      .object({
        email: z.string().min(3).max(320).optional().openapi({ example: "hr@example.com" }),
        sms: z.string().min(1).max(11).optional().openapi({ example: "Example" }),
      })
      .optional()
      .openapi({
        description:
          "Send as one of the app's senders instead of its default. Anything not on the app's list is refused with 403 sender_not_allowed.",
      }),
  })
  .openapi("SendMessage");

const PlanEntrySchema = z
  .object({
    channel: z.enum(CHANNELS),
    decision: z.enum(["send", "fallback", "skip"]),
    reason_code: z.string().openapi({
      description:
        "requested, on_whatsapp, whatsapp_unchecked, sms_fallback, whatsapp_failed, sms_instead_of_whatsapp, email_given, no_address, " +
        "no_content, opted_out, not_on_whatsapp, channel_not_allowed, provider_not_configured, whatsapp_disconnected, push_devices, no_push_device, " +
        "no_contact",
    }),
    reason: z.string(),
    sender: z.string().nullable().optional().openapi({ description: "Sender used when the channel sends" }),
    checked_at: z.string().optional().openapi({ description: "When the WhatsApp lookup behind the decision was made" }),
    fallback_after_minutes: z.number().optional(),
    disconnected_since: z
      .string()
      .optional()
      .openapi({ description: "WhatsApp skipped because its instance is disconnected: since when (ISO 8601)" }),
    whatsapp_error: z
      .string()
      .optional()
      .openapi({ description: "whatsapp_failed: the delivery error WhatsApp failed with, e.g. whatsapp_template_required" }),
    devices: z.number().int().optional().openapi({ description: "Push: devices the person had registered when the message was accepted" }),
  })
  .openapi("PlanEntry");

const ChannelErrorSchema = z
  .object({
    code: z.enum(DELIVERY_ERROR_CODES).openapi({ description: "Normalized delivery error (docs/errors.md#delivery-errors)" }),
    reason: z.string(),
    retryable: z.boolean().openapi({ description: "Sending the same message again later may work" }),
    provider_code: z.union([z.string(), z.number()]).nullable(),
    provider_message: z.string().nullable(),
  })
  .openapi("ChannelError");

const TimestampsSchema = z.object({
  queued_at: z.string().optional(),
  sent_at: z.string().optional(),
  delivered_at: z.string().optional(),
  read_at: z.string().optional(),
  failed_at: z.string().optional(),
  skipped_at: z.string().optional(),
  cancelled_at: z.string().optional(),
});

const ChannelSchema = z
  .object({
    id: z.string().nullable().openapi({ description: "Delivery id; null for an SMS fallback not created yet" }),
    channel: z.enum(CHANNELS),
    status: z.enum(PUBLIC_STATUSES),
    sender: z.string().nullable(),
    provider: z.string().nullable(),
    provider_message_id: z.string().nullable(),
    attempts: z.number().int(),
    skip_reason: z.object({ code: z.string(), reason: z.string() }).nullable(),
    error: ChannelErrorSchema.nullable(),
    fallback_for: z.string().nullable().openapi({ description: "SMS: id of the WhatsApp delivery it replaced" }),
    replaced_by: z.string().nullable().openapi({ description: "WhatsApp: id of the SMS delivery that replaced it" }),
    scheduled_at: z.string().nullable().openapi({ description: "fallback_scheduled: when the SMS goes out unless WhatsApp is delivered" }),
    timestamps: TimestampsSchema,
    timeline: z.array(z.object({ status: z.enum(PUBLIC_STATUSES), at: z.string(), note: z.string().optional() })),
    provider_response: z
      .record(z.string(), z.unknown())
      .nullable()
      .openapi({ description: "The provider's raw last response/status. Not normalized; for debugging only." }),
  })
  .openapi("Channel");

const EXAMPLE_MESSAGE = {
  id: "6f1c2b9e-3a7d-4c1e-9b0a-5d2e8f4a1c3b",
  object: "message",
  app: "helpdesk",
  subject: "Ticket #1042 updated",
  status: "queued",
  to: { phone: "12025550101", email: "agent@example.com", user: null },
  plan: [
    {
      channel: "whatsapp",
      decision: "send",
      reason_code: "on_whatsapp",
      reason: "The number is on WhatsApp (checked 2026-12-05).",
      checked_at: "2026-12-05T08:12:00.000Z",
      sender: "main",
    },
    {
      channel: "sms",
      decision: "fallback",
      reason_code: "sms_fallback",
      reason: "Sent only if WhatsApp fails, or is not delivered within 10 minutes of being sent.",
      fallback_after_minutes: 10,
      sender: "Example",
    },
    { channel: "email", decision: "send", reason_code: "email_given", reason: "An email address was given.", sender: "noreply@example.com" },
  ],
  channels: [
    {
      id: "0b8f0a52-7e0e-4f4e-9a55-1d3c2b1a0f9e",
      channel: "whatsapp",
      status: "queued",
      sender: "main",
      provider: null,
      provider_message_id: null,
      attempts: 0,
      skip_reason: null,
      error: null,
      fallback_for: null,
      replaced_by: null,
      scheduled_at: null,
      timestamps: { queued_at: "2026-12-07T09:30:00.000Z" },
      timeline: [{ status: "queued", at: "2026-12-07T09:30:00.000Z" }],
      provider_response: null,
    },
    {
      id: "4d7e1c9a-2b3f-4a5e-8c6d-7e8f9a0b1c2d",
      channel: "email",
      status: "queued",
      sender: "noreply@example.com",
      provider: null,
      provider_message_id: null,
      attempts: 0,
      skip_reason: null,
      error: null,
      fallback_for: null,
      replaced_by: null,
      scheduled_at: null,
      timestamps: { queued_at: "2026-12-07T09:30:00.000Z" },
      timeline: [{ status: "queued", at: "2026-12-07T09:30:00.000Z" }],
      provider_response: null,
    },
    {
      id: null,
      channel: "sms",
      status: "fallback_scheduled",
      sender: "Example",
      provider: null,
      provider_message_id: null,
      attempts: 0,
      skip_reason: null,
      error: null,
      fallback_for: "0b8f0a52-7e0e-4f4e-9a55-1d3c2b1a0f9e",
      replaced_by: null,
      scheduled_at: null,
      timestamps: {},
      timeline: [{ status: "fallback_scheduled", at: "2026-12-07T09:30:00.000Z" }],
      provider_response: null,
    },
  ],
  created_at: "2026-12-07T09:30:00.000Z",
  updated_at: "2026-12-07T09:30:00.000Z",
  links: { self: "https://relay.example.com/v1/messages/6f1c2b9e-3a7d-4c1e-9b0a-5d2e8f4a1c3b" },
};

const FAILED_SMS_CHANNEL = {
  ...EXAMPLE_MESSAGE.channels[0]!,
  id: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
  channel: "sms",
  status: "failed",
  sender: "Example",
  provider: "msgowl",
  provider_message_id: "8848",
  attempts: 1,
  error: {
    code: "recipient_invalid",
    reason: "The operator reported the number as invalid.",
    retryable: false,
    provider_code: "delivery_status=6 sms_status=6",
    provider_message: null,
  },
  timestamps: { queued_at: "2026-12-07T09:30:00.000Z", sent_at: "2026-12-07T09:30:02.000Z", failed_at: "2026-12-07T09:31:10.000Z" },
  timeline: [
    { status: "queued", at: "2026-12-07T09:30:00.000Z" },
    { status: "sent", at: "2026-12-07T09:30:02.000Z" },
    { status: "failed", at: "2026-12-07T09:31:10.000Z", note: "The operator reported the number as invalid." },
  ],
  provider_response: { providerMessageId: "8848", status: "sent", last_status: { status: 4, delivery_status: 6, sms_status: 6 } },
};

const MessageSchema = z
  .object({
    id: z.string(),
    object: z.literal("message"),
    app: z.string(),
    subject: z.string().nullable().openapi({ description: "The email subject, when one was given (null once redacted)" }),
    status: z.enum(PUBLIC_STATUSES).openapi({
      description: "Overall: the furthest any live channel got (read > delivered > sent > sending > queued); failed when all failed",
    }),
    to: z
      .object({
        phone: z.string().nullable(),
        email: z.string().nullable(),
        user: z.string().nullable().openapi({ description: "Entra object id when the message was sent with to.user" }),
      })
      .openapi({ description: "Recipient as normalized (phone and email from the person's contact for to.user)" }),
    plan: z.array(PlanEntrySchema).openapi({ description: "Routing decision per channel, with the reason" }),
    channels: z.array(ChannelSchema),
    created_at: z.string(),
    updated_at: z.string(),
    links: z.object({ self: z.string() }),
  })
  .openapi("Message", { example: EXAMPLE_MESSAGE });

const WebhookEventSchema = z
  .object({
    id: z.string().openapi({ example: "evt_2c1d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f", description: "Same on every retry; dedupe on it" }),
    object: z.literal("event"),
    type: z.enum(WEBHOOK_EVENTS),
    created_at: z.string(),
    data: z.object({ channel: ChannelSchema.nullable(), message: MessageSchema }),
  })
  .openapi("WebhookEvent", {
    description:
      "POSTed to the app's status webhook URL. Headers: RelayBoss-Event-Id, RelayBoss-Event-Type, RelayBoss-Timestamp and " +
      "RelayBoss-Signature (t=<unix>,v1=<hex HMAC-SHA256 of `<t>.<raw body>` with the app's webhook secret).",
  });

const AttachmentSchema = z
  .object({
    id: z.string(),
    filename: z.string(),
    content_type: z.string(),
    size: z.number(),
    sha256: z.string(),
    expires_at: z.string(),
  })
  .openapi("Attachment", {
    example: {
      id: "3c2b1a09-8f7e-4d6c-9b5a-4f3e2d1c0b9a",
      filename: "report.pdf",
      content_type: "application/pdf",
      size: 48213,
      sha256: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
      expires_at: "2027-01-06T09:30:00.000Z",
    },
  });

const requestIdHeader = { "X-Request-Id": { description: "Echo of the caller's X-Request-Id, or a new id", schema: { type: "string" as const } } };
const rateLimitResponseHeaders = {
  ...requestIdHeader,
  "RateLimit-Limit": { description: "Requests allowed per window", schema: { type: "integer" as const } },
  "RateLimit-Remaining": { description: "Requests left in this window", schema: { type: "integer" as const } },
  "RateLimit-Reset": { description: "Seconds until the window resets", schema: { type: "integer" as const } },
  "RateLimit-Policy": { description: 'Limit and window, e.g. "120;w=60"', schema: { type: "string" as const } },
};

const commonErrors = {
  401: problemResponse("Missing, unknown or revoked API key, or the app is disabled", [
    ["unauthorized", "The API key is unknown or has been revoked."],
  ]),
  429: {
    ...problemResponse("Rate limited: wait for Retry-After seconds", [
      ["rate_limited", 'App "helpdesk" may make 120 requests per minute; try again in 17 s.', { retry_after: 17 }],
    ]),
    headers: { ...rateLimitResponseHeaders, "Retry-After": { description: "Seconds to wait", schema: { type: "integer" as const } } },
  },
  500: problemResponse("Unexpected error; quote request_id when reporting it", [["internal_error", "Something went wrong inside RelayBoss."]]),
  503: {
    ...problemResponse("Temporarily unavailable (database unreachable); retry after Retry-After", [
      ["service_unavailable", "RelayBoss cannot reach its database right now."],
    ]),
    headers: { "Retry-After": { description: "Seconds to wait", schema: { type: "integer" as const } } },
  },
};

const sendRoute = createRoute({
  method: "post",
  path: "/v1/messages",
  tags: ["messages"],
  summary: "Send a message",
  description:
    "Validates, plans and queues a message. The response explains the routing plan per channel. Repeat a request " +
    "safely with an Idempotency-Key: the same key and body return the original message with `Idempotent-Replayed: true`; " +
    "the same key with a different body is a 409.",
  security: [{ bearer: [] }],
  request: {
    headers: z.object({
      "idempotency-key": z
        .string()
        .min(1)
        .max(200)
        .optional()
        .openapi({ description: "Repeat a request safely: the same key and body return the original message" }),
    }),
    body: {
      required: true,
      content: {
        "application/json": {
          schema: SendMessageBody,
          examples: {
            text: {
              summary: "Text everywhere (email in the clean layout, no header or footer)",
              value: {
                to: { phone: "+1 202 555 0101", email: "agent@example.com" },
                content: { subject: "Ticket #1042 updated", text: "Alex replied to ticket #1042." },
              },
            },
            email_layout: {
              summary: "Markdown email with the app's own header and footer (RelayBoss adds none)",
              value: {
                to: { email: "someone@example.com" },
                content: {
                  subject: "Your receipt",
                  text: "Thanks for your order 4711.",
                  markdown: "Thanks for your order **4711**.",
                  email: {
                    layout: {
                      header: { name: "Example Shop", logoUrl: "https://shop.example.com/logo.png", href: "https://shop.example.com" },
                      footer: "Example Shop, Male · [Unsubscribe](https://shop.example.com/u)",
                      preheader: "Receipt for order 4711",
                    },
                  },
                },
              },
            },
            person: {
              summary: "A person by Entra object id (their contact's phone number and email address)",
              value: {
                to: { user: "3f1c2b9e-0000-4000-8000-0000000000c1" },
                content: { subject: "Ticket #1042 updated", text: "Alex replied to ticket #1042." },
              },
            },
            dhivehi: {
              summary: "Dhivehi (email right to left, larger Thaana font)",
              value: { to: { phone: "+1 202 555 0101" }, content: { text: "ފޮނުވިއްޖެ" } },
            },
            html: {
              summary: "Per-channel text and the app's own HTML",
              value: {
                to: { phone: "+1 202 555 0101", email: "someone@example.com" },
                content: {
                  subject: "Your order has shipped",
                  text: "Your order 4711 has shipped. Track it at https://shop.example.com/t/4711",
                  html: "<p>Your order <b>4711</b> has shipped.</p><p><a href=\"https://shop.example.com/t/4711\">Track it</a></p>",
                  sms: "Order 4711 shipped: https://shop.example.com/t/4711",
                },
              },
            },
            meta_template: {
              summary: "WhatsApp through Meta with the app's own approved template (SMS gets the text)",
              value: {
                to: { phone: "+1 202 555 0101" },
                content: { text: "Alex replied to ticket #1042." },
                whatsapp: {
                  meta: {
                    template: {
                      name: "ticket_updated",
                      language: { code: "en" },
                      components: [{ type: "body", parameters: [{ type: "text", text: "Alex" }, { type: "text", text: "#1042" }] }],
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
  responses: {
    202: {
      description: "Accepted and queued (or a replay of an earlier request with the same Idempotency-Key)",
      headers: {
        ...rateLimitResponseHeaders,
        Location: { description: "URL of the message", schema: { type: "string" } },
        "Idempotent-Replayed": { description: '"true" when this is a replay of an earlier request', schema: { type: "string" } },
      },
      content: { "application/json": { schema: MessageSchema } },
    },
    400: problemResponse("The request is malformed or fails validation", [
      [
        "validation_failed",
        "2 fields are invalid: body.to, body.content.text.",
        {
          errors: [
            { field: "body.to", code: "custom", message: "Give to.phone, to.email or to.user." },
            { field: "body.content.text", code: "required", message: "Required." },
          ],
        },
      ],
      ["malformed_json", "The request body is not valid JSON."],
    ]),
    ...commonErrors,
    403: problemResponse("The key lacks a scope or channel, or the sender is not allowed for this app", [
      ["insufficient_scope", 'This key or token lacks the "messages:send" scope.', { required_scope: "messages:send" }],
      ["channel_not_allowed", "This API key may not send on whatsapp.", { channels: ["whatsapp"] }],
      ["sender_not_allowed", 'email sender "ceo@example.com" is not one of app "helpdesk"\'s senders.'],
    ]),
    409: problemResponse("Idempotency-Key reused with a different body", [
      [
        "idempotency_conflict",
        'Idempotency-Key "ticket-1042-reply" was already used for message 6f1c2b9e-3a7d-4c1e-9b0a-5d2e8f4a1c3b with a different request body.',
        { message_id: "6f1c2b9e-3a7d-4c1e-9b0a-5d2e8f4a1c3b" },
      ],
    ]),
    413: problemResponse("Body over 1 MiB", [["payload_too_large", "The request body is larger than 1048576 bytes."]]),
    415: problemResponse("Not JSON", [["unsupported_media_type", 'Send the body as JSON with "Content-Type: application/json".']]),
    422: problemResponse("Valid JSON, but the message cannot be sent as asked", [
      [
        "sms_too_long",
        "The SMS needs 4 parts; the limit is 3.",
        { sms: { encoding: "ucs2", units: 260, segments: 4, remaining: 8, max_segments: 3 } },
      ],
      [
        "invalid_content",
        "Email needs a subject: give content.subject, or leave to.email out.",
        { errors: [{ field: "body.content.subject", code: "required", message: "Required to send email." }] },
      ],
      ["invalid_phone", '"12" is not a valid phone number.'],
      ["no_recipient", "Give to.phone, to.email or to.user."],
      [
        "unknown_user",
        "No contact has Entra object id 3f1c2b9e-0000-4000-8000-0000000000c1.",
        { errors: [{ field: "body.to.user", code: "unknown_user", message: "No contact has this Entra object id." }] },
      ],
      ["unknown_attachment", "unknown attachment(s): 3c2b1a09-8f7e-4d6c-9b5a-4f3e2d1c0b9a"],
    ]),
  },
});

const getRoute = createRoute({
  method: "get",
  path: "/v1/messages/{id}",
  tags: ["messages"],
  summary: "Message status, per channel, with errors and a timeline",
  security: [{ bearer: [] }],
  request: { params: z.object({ id: z.uuid() }) },
  responses: {
    200: {
      description: "The message",
      headers: rateLimitResponseHeaders,
      content: {
        "application/json": {
          schema: MessageSchema,
          examples: {
            queued: { value: EXAMPLE_MESSAGE },
            failed: {
              value: {
                ...EXAMPLE_MESSAGE,
                status: "failed",
                plan: [
                  {
                    channel: "sms",
                    decision: "send",
                    reason_code: "requested",
                    reason: 'SMS was requested in "channels".',
                    sender: "Example",
                  },
                ],
                channels: [FAILED_SMS_CHANNEL],
              },
            },
          },
        },
      },
    },
    400: problemResponse("The id is not a UUID", [
      ["validation_failed", "param.id: Must be a UUID.", { errors: [{ field: "param.id", code: "invalid_format", message: "Must be a UUID." }] }],
    ]),
    ...commonErrors,
    403: problemResponse("The key lacks messages:read", [
      ["insufficient_scope", 'This key or token lacks the "messages:read" scope.', { required_scope: "messages:read" }],
    ]),
    404: problemResponse("No such message for this app", [["not_found", "Message 6f1c2b9e-3a7d-4c1e-9b0a-5d2e8f4a1c3b not found for this app."]]),
  },
});

const uploadRoute = createRoute({
  method: "post",
  path: "/v1/attachments",
  tags: ["attachments"],
  summary: "Upload an attachment (multipart) or have RelayBoss fetch it from a URL",
  security: [{ bearer: [] }],
  request: {
    body: {
      required: true,
      content: {
        "multipart/form-data": {
          schema: z.object({ file: z.any().openapi({ type: "string", format: "binary" }) }),
        },
        "application/json": {
          schema: z.object({ url: z.url(), filename: z.string().max(200).optional() }),
        },
      },
    },
  },
  responses: {
    201: {
      description: "Stored",
      headers: rateLimitResponseHeaders,
      content: { "application/json": { schema: AttachmentSchema } },
    },
    400: problemResponse("Missing file, empty file or a refused URL", [
      ["validation_failed", "body.file: Required.", { errors: [{ field: "body.file", code: "required", message: "Required." }] }],
      ["empty_file", "The uploaded file is empty."],
      ["fetch_failed", "host files.evil.example is not allowed"],
    ]),
    ...commonErrors,
    403: problemResponse("The key lacks attachments:write", [
      ["insufficient_scope", 'This key or token lacks the "attachments:write" scope.', { required_scope: "attachments:write" }],
    ]),
    413: problemResponse("File over ATTACHMENT_MAX_BYTES", [["payload_too_large", "The attachment is larger than 26214400 bytes."]]),
    415: problemResponse("Neither multipart/form-data nor JSON", [
      ["unsupported_media_type", "Upload the file as multipart/form-data (field \"file\") or send JSON {\"url\": ...}."],
    ]),
    502: problemResponse("The URL could not be fetched", [["fetch_failed", "upstream answered HTTP 404"]]),
  },
});

const OptOutSchema = z
  .object({
    id: z.uuid(),
    kind: z.enum(["phone", "email"]),
    value: z.string().openapi({ description: "Phone number (digits, with country code) or email address, as normalized" }),
    app: z.string().nullable().openapi({ description: "App it applies to; null = every app (set by an admin)" }),
    channel: z
      .enum(ADDRESS_CHANNELS)
      .nullable()
      .openapi({ description: "Channel it applies to; null = every channel (WhatsApp and SMS for a phone, email for an address)" }),
    reason: z.string().nullable(),
    source: z.enum(["admin", "app"]).openapi({ description: "Added by an admin, or by the app through this API" }),
    created_at: z.string(),
  })
  .openapi("OptOut", {
    description:
      "A recipient who must not get messages from this app on a channel (or on any channel). Routing skips the channel " +
      '(plan reason "opted_out") and auto mode uses the next allowed one: opted out of WhatsApp -> SMS.',
    example: {
      id: "2b7e0c1a-4d5f-4e6a-8b9c-0d1e2f3a4b5c",
      kind: "phone",
      value: "12025550101",
      app: "helpdesk",
      channel: "whatsapp",
      reason: "Asked to stop WhatsApp messages",
      source: "app",
      created_at: "2026-12-12T08:00:00.000Z",
    },
  });

const OptOutBody = z
  .object({
    kind: z.enum(["phone", "email"]),
    value: z.string().min(3).max(320).openapi({ example: "+1 202 555 0101" }),
    channel: z
      .enum(ADDRESS_CHANNELS)
      .optional()
      .openapi({ description: "Only this channel (whatsapp or sms for a phone). Leave out to opt out of every channel for this app." }),
    reason: z.string().trim().max(500).optional(),
  })
  .openapi("NewOptOut");

const optOutListRoute = createRoute({
  method: "get",
  path: "/v1/opt-outs",
  tags: ["opt-outs"],
  summary: "List this app's opt-outs",
  description: "Opt-outs added for this app (by the app or an admin). Opt-outs an admin set for every app are not listed.",
  security: [{ bearer: [] }],
  request: {
    query: z.object({
      kind: z.enum(["phone", "email"]).optional(),
      value: z.string().max(320).optional().openapi({ description: "Recipient (exact, normalized like the send API)" }),
      channel: z.enum(ADDRESS_CHANNELS).optional().openapi({ description: "Only opt-outs that block this channel" }),
    }),
  },
  responses: {
    200: {
      description: "Opt-outs, newest first (at most 1000)",
      headers: rateLimitResponseHeaders,
      content: { "application/json": { schema: z.object({ items: z.array(OptOutSchema) }).openapi("OptOutList") } },
    },
    ...commonErrors,
    403: problemResponse("The key lacks opt-outs:read", [
      ["insufficient_scope", 'This key or token lacks the "opt-outs:read" scope.', { required_scope: "opt-outs:read" }],
    ]),
    422: problemResponse("value is not a valid phone number or address", [["invalid_value", "not a valid phone number"]]),
  },
});

const optOutCreateRoute = createRoute({
  method: "post",
  path: "/v1/opt-outs",
  tags: ["opt-outs"],
  summary: "Opt a recipient out of this app's messages (one channel or all)",
  description:
    "Stops this app's messages to the recipient on `channel`, or on every channel when it is left out. Safe to repeat: " +
    "an existing opt-out with the same scope is returned with 200. Channels an admin locked for the app (e.g. SMS for " +
    "one-time codes) cannot be opted out of (409 opt_out_locked).",
  security: [{ bearer: [] }],
  request: { body: { required: true, content: { "application/json": { schema: OptOutBody } } } },
  responses: {
    200: { description: "Already opted out", headers: rateLimitResponseHeaders, content: { "application/json": { schema: OptOutSchema } } },
    201: { description: "Opted out", headers: rateLimitResponseHeaders, content: { "application/json": { schema: OptOutSchema } } },
    400: problemResponse("Missing or malformed fields", [
      ["validation_failed", "body.kind: Required.", { errors: [{ field: "body.kind", code: "required", message: "Required." }] }],
    ]),
    ...commonErrors,
    403: problemResponse("The key lacks opt-outs:write", [
      ["insufficient_scope", 'This key or token lacks the "opt-outs:write" scope.', { required_scope: "opt-outs:write" }],
    ]),
    409: problemResponse("The app does not let recipients opt out of that channel", [
      ["opt_out_locked", "This app does not let recipients opt out of sms.", { locked_channels: ["sms"] }],
    ]),
    422: problemResponse("Not a valid number or address, or a channel the address cannot get", [
      ["invalid_value", "a phone opt-out cannot be for email"],
    ]),
  },
});

const optOutDeleteRoute = createRoute({
  method: "delete",
  path: "/v1/opt-outs/{id}",
  tags: ["opt-outs"],
  summary: "Remove one of this app's opt-outs",
  security: [{ bearer: [] }],
  request: { params: z.object({ id: z.uuid() }) },
  responses: {
    200: { description: "Removed", headers: rateLimitResponseHeaders, content: { "application/json": { schema: OptOutSchema } } },
    400: problemResponse("The id is not a UUID", [
      ["validation_failed", "param.id: Must be a UUID.", { errors: [{ field: "param.id", code: "invalid_format", message: "Must be a UUID." }] }],
    ]),
    ...commonErrors,
    403: problemResponse("The key lacks opt-outs:write", [
      ["insufficient_scope", 'This key or token lacks the "opt-outs:write" scope.', { required_scope: "opt-outs:write" }],
    ]),
    404: problemResponse("No such opt-out for this app", [["not_found", "Opt-out 2b7e0c1a-4d5f-4e6a-8b9c-0d1e2f3a4b5c not found for this app."]]),
  },
});

const DEVICE_EXAMPLE = {
  id: "8d3e6f1a-2b4c-4d5e-9f60-718293a4b5c6",
  user: "3f1c2b9e-0000-4000-8000-0000000000c1",
  app: "launcher",
  label: "Chrome on Android",
  user_agent: "Mozilla/5.0 (Linux; Android 15) ...",
  push_service: "fcm.googleapis.com",
  created_at: "2026-12-14T08:00:00.000Z",
  last_seen_at: "2026-12-14T08:00:00.000Z",
  last_pushed_at: null,
};

const DeviceSchema = z
  .object({
    id: z.uuid(),
    user: z.string().openapi({ description: "Entra object id of the person (lower case)" }),
    app: z.string().openapi({ description: "App that registered (or last refreshed) the device" }),
    label: z.string().nullable().openapi({ description: 'Shown to the person, e.g. "Chrome on Android"' }),
    user_agent: z.string().nullable(),
    push_service: z.string().openapi({ description: "Host of the push service; the endpoint itself is never returned" }),
    created_at: z.string(),
    last_seen_at: z.string().openapi({ description: "Last register/refresh" }),
    last_pushed_at: z.string().nullable().openapi({ description: "Last push the push service accepted" }),
  })
  .openapi("Device", { description: "A browser or installed web app of a person that receives push notifications", example: DEVICE_EXAMPLE });

const EntraOidField = z.string().regex(ENTRA_OID, { message: "Must be an Entra object id (a GUID)." });

const RegisterDeviceBody = z
  .object({
    user: EntraOidField.openapi({ description: "Entra object id of the signed-in person", example: "3f1c2b9e-0000-4000-8000-0000000000c1" }),
    endpoint: z.string().min(10).max(2_000).openapi({
      description: "PushSubscription.endpoint (https, on an allowed push service: PUSH_ENDPOINT_ALLOWED_HOSTS)",
      example: "https://fcm.googleapis.com/fcm/send/c1x...",
    }),
    keys: z
      .object({
        p256dh: z.string().min(1).max(200).openapi({ description: "PushSubscription keys.p256dh (base64url)" }),
        auth: z.string().min(1).max(100).openapi({ description: "PushSubscription keys.auth (base64url)" }),
      })
      .openapi({ description: "From PushSubscription.toJSON().keys" }),
    label: z.string().trim().max(100).optional().openapi({ example: "Chrome on Android" }),
    user_agent: z.string().trim().max(500).optional(),
  })
  .openapi("RegisterDevice", {
    description: "A browser push subscription (PushSubscription.toJSON()) for a person, made with the key from GET /v1/push/public-key",
  });

const devicesScopeError = {
  403: problemResponse("The key lacks inbox:proxy", [
    ["insufficient_scope", 'This key or token lacks the "inbox:proxy" scope.', { required_scope: "inbox:proxy" }],
  ]),
};

const pushNotConfigured = {
  409: problemResponse("Push is not set up on this RelayBoss", [
    ["push_not_configured", "Push notifications are not configured (PUSH_PROVIDER=none)."],
  ]),
};

const pushPublicKeyRoute = createRoute({
  method: "get",
  path: "/v1/push/public-key",
  tags: ["devices"],
  summary: "VAPID public key for browser push subscriptions",
  description:
    "The applicationServerKey to pass to PushManager.subscribe(). When it changes, existing subscriptions stop " +
    "working: unsubscribe and subscribe again with the new key, then register the new subscription.",
  security: [{ bearer: [] }],
  responses: {
    200: {
      description: "The key (base64url, uncompressed P-256 point)",
      headers: rateLimitResponseHeaders,
      content: {
        "application/json": {
          schema: z.object({ public_key: z.string() }).openapi("PushPublicKey", { example: { public_key: "BNc...base64url...Q" } }),
        },
      },
    },
    ...commonErrors,
    ...devicesScopeError,
    ...pushNotConfigured,
  },
});

const deviceRegisterRoute = createRoute({
  method: "post",
  path: "/v1/devices",
  tags: ["devices"],
  summary: "Register (or refresh) a person's push device",
  description:
    "Server to server, from the app that owns the service worker. The endpoint identifies the device: registering it " +
    "again refreshes it (200), also when the browser is now signed in as someone else (it moves to that person). A " +
    "person keeps their 20 most recently seen devices. Register again on every app start to keep last_seen_at fresh.",
  security: [{ bearer: [] }],
  request: { body: { required: true, content: { "application/json": { schema: RegisterDeviceBody } } } },
  responses: {
    200: { description: "Refreshed", headers: rateLimitResponseHeaders, content: { "application/json": { schema: DeviceSchema } } },
    201: { description: "Registered", headers: rateLimitResponseHeaders, content: { "application/json": { schema: DeviceSchema } } },
    400: problemResponse("Missing or malformed fields", [
      [
        "validation_failed",
        "body.user: Must be an Entra object id (a GUID).",
        { errors: [{ field: "body.user", code: "invalid_format", message: "Must be an Entra object id (a GUID)." }] },
      ],
    ]),
    ...commonErrors,
    ...devicesScopeError,
    ...pushNotConfigured,
    422: problemResponse("Endpoint not https or not on an allowed push service, or keys of the wrong size", [
      [
        "invalid_value",
        "Push service push.example.net is not allowed (PUSH_ENDPOINT_ALLOWED_HOSTS).",
        { errors: [{ field: "body.endpoint", code: "endpoint_not_allowed", message: "Push service push.example.net is not allowed (PUSH_ENDPOINT_ALLOWED_HOSTS)." }] },
      ],
    ]),
  },
});

const deviceListRoute = createRoute({
  method: "get",
  path: "/v1/devices",
  tags: ["devices"],
  summary: "List a person's push devices",
  security: [{ bearer: [] }],
  request: { query: z.object({ user: EntraOidField.openapi({ description: "Entra object id of the person" }) }) },
  responses: {
    200: {
      description: "Devices, most recently seen first",
      headers: rateLimitResponseHeaders,
      content: { "application/json": { schema: z.object({ items: z.array(DeviceSchema) }).openapi("DeviceList") } },
    },
    400: problemResponse("user missing or not a GUID", [
      ["validation_failed", "query.user: Required.", { errors: [{ field: "query.user", code: "invalid_type", message: "Required." }] }],
    ]),
    ...commonErrors,
    ...devicesScopeError,
  },
});

const deviceDeleteRoute = createRoute({
  method: "delete",
  path: "/v1/devices/{id}",
  tags: ["devices"],
  summary: "Remove a push device",
  description: "On sign-out, or when the person turns notifications off on that device.",
  security: [{ bearer: [] }],
  request: { params: z.object({ id: z.uuid() }) },
  responses: {
    200: { description: "Removed", headers: rateLimitResponseHeaders, content: { "application/json": { schema: DeviceSchema } } },
    400: problemResponse("The id is not a UUID", [
      ["validation_failed", "param.id: Must be a UUID.", { errors: [{ field: "param.id", code: "invalid_format", message: "Must be a UUID." }] }],
    ]),
    ...commonErrors,
    ...devicesScopeError,
    404: problemResponse("No such device", [["not_found", "Device 8d3e6f1a-2b4c-4d5e-9f60-718293a4b5c6 not found."]]),
  },
});

const deviceUnregisterRoute = createRoute({
  method: "post",
  path: "/v1/devices/unregister",
  tags: ["devices"],
  summary: "Remove a push device by its endpoint",
  description: "For when the caller only knows the browser's PushSubscription.endpoint (e.g. after pushManager.unsubscribe()).",
  security: [{ bearer: [] }],
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: z.object({ endpoint: z.string().min(10).max(2_000) }).openapi("UnregisterDevice") } },
    },
  },
  responses: {
    200: { description: "Removed", headers: rateLimitResponseHeaders, content: { "application/json": { schema: DeviceSchema } } },
    400: problemResponse("endpoint missing", [
      ["validation_failed", "body.endpoint: Required.", { errors: [{ field: "body.endpoint", code: "invalid_type", message: "Required." }] }],
    ]),
    ...commonErrors,
    ...devicesScopeError,
    404: problemResponse("No device has this endpoint", [["not_found", "No device has this endpoint."]]),
  },
});

const NotificationBody = z
  .object({
    to: z
      .object({
        user: EntraOidField.openapi({ description: "Entra object id of the person", example: "3f1c2b9e-0000-4000-8000-0000000000c1" }),
      })
      .openapi({ description: "The person" }),
    approval: z.boolean().default(false).openapi({
      description:
        "true: WhatsApp (SMS fallback, like POST /v1/messages), push with urgency high, and the inbox: someone is waiting " +
        "for this person. false: push and inbox only, never WhatsApp.",
    }),
    kind: z.string().trim().min(1).max(64).openapi({ description: "The app's event name, shown and filterable in the inbox", example: "ticket_updated" }),
    title: z.string().trim().min(1).max(200).openapi({ example: "Ticket updated" }),
    text: z.string().trim().min(1).max(1_000).openapi({ description: "Plain text", example: "Ticket 42 was updated: the printer on floor 2 is fixed." }),
    link: z
      .url({ protocol: /^https?$/, error: "an http(s):// URL" })
      .max(2_000)
      .optional()
      .openapi({ description: "Where a tap goes. Must be on the app's link origin (422 link_not_allowed).", example: "https://helpdesk.example.com/tickets/42" }),
    group: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .optional()
      .openapi({ description: "Newer notifications with the same group replace older ones on the device (push tag)", example: "ticket-42" }),
    sensitive: z.boolean().default(false).openapi({
      description: 'true: the push shows only "New item in <app>"; the title and text are only in the inbox',
    }),
    urgency: z.enum(["normal", "high"]).optional().openapi({
      description:
        'Push only. "high": the push service delivers at once and wakes a sleeping device; keep it for what cannot wait. ' +
        '"normal" (default, "high" for approvals): it may wait until the device is in use.',
    }),
    ttl: z.number().int().min(0).max(2_419_200).optional().openapi({
      description:
        "Push only. Seconds the push service keeps it for a device it cannot reach, then drops it (default: PUSH_TTL_SECONDS, 24 hours). " +
        "Short for what is worthless later. The inbox item stays.",
      example: 30,
    }),
    repeat: z
      .object({
        every: z.number().int().min(10).max(60).openapi({ description: "Seconds between them", example: 10 }),
        times: z.number().int().min(1).max(5).openapi({ description: "How many more after the first", example: 3 }),
      })
      .optional()
      .openapi({
        description:
          "Push only. Push it again, with the same tag, until the person or your app marks it read (POST /v1/notifications/read, or its inbox " +
          "item). No new inbox items. Give a `group`, so the device replaces the one before.",
      }),
    whatsapp: z
      .object({ text: z.string().trim().min(1).max(4_096).optional() })
      .optional()
      .openapi({ description: "WhatsApp text of an approval (default: title, text and link). Ignored when approval is false." }),
  })
  .openapi("SendNotification");

const NOTIFICATION_EXAMPLE = {
  id: "6f1c2b9e-3a7d-4c1e-9b0a-5d2e8f4a1c3b",
  object: "notification",
  app: "helpdesk",
  user: "3f1c2b9e-0000-4000-8000-0000000000c1",
  approval: false,
  status: "queued",
  inbox_item: "c0a8012e-7f3b-4b6e-9d21-2f6a3e9b7c10",
  read_at: null,
  channels: [{ channel: "push", status: "queued", devices: 2 }],
  created_at: "2026-12-14T09:30:00.000Z",
  links: { self: "https://relay.example.com/v1/notifications/6f1c2b9e-3a7d-4c1e-9b0a-5d2e8f4a1c3b" },
};

const NotificationSchema = z
  .object({
    id: z.string().openapi({ description: "Notification id (also the id the push carries)" }),
    object: z.literal("notification"),
    app: z.string(),
    user: z.string().openapi({ description: "Entra object id of the person (lower case)" }),
    approval: z.boolean(),
    status: z.enum(PUBLIC_STATUSES).openapi({ description: "Overall status of the channels (skipped when there was nothing to send on)" }),
    inbox_item: z.string().openapi({ description: "The person's inbox item" }),
    read_at: z.string().nullable().openapi({ description: "When the inbox item was marked read" }),
    channels: z.array(
      z.object({
        channel: z.enum(CHANNELS),
        status: z.enum(PUBLIC_STATUSES),
        devices: z.number().int().optional().openapi({ description: "Push: devices the person had when it was accepted" }),
        reason: z.string().optional().openapi({
          description: "Skip reason code of a skipped channel: no_push_device (push), no_contact (no contact has the id), no_address (no phone)",
          example: "no_push_device",
        }),
      }),
    ),
    created_at: z.string(),
    links: z.object({ self: z.string() }),
  })
  .openapi("Notification", { example: NOTIFICATION_EXAMPLE });

const INBOX_ITEM_EXAMPLE = {
  id: "c0a8012e-7f3b-4b6e-9d21-2f6a3e9b7c10",
  notification: "6f1c2b9e-3a7d-4c1e-9b0a-5d2e8f4a1c3b",
  app: "helpdesk",
  app_name: "Helpdesk",
  kind: "ticket_updated",
  approval: false,
  title: "Ticket updated",
  text: "Ticket 42 was updated: the printer on floor 2 is fixed.",
  link: "https://helpdesk.example.com/tickets/42",
  group: "ticket-42",
  created_at: "2026-12-14T09:30:00.000Z",
  read_at: null,
};

const InboxItemSchema = z
  .object({
    id: z.uuid(),
    notification: z.string().openapi({ description: "Id of the notification" }),
    app: z.string(),
    app_name: z.string(),
    kind: z.string(),
    approval: z.boolean(),
    title: z.string().nullable().openapi({ description: "Null after the content retention period: show it as removed" }),
    text: z.string().nullable().openapi({ description: "Null after the content retention period" }),
    link: z.string().nullable(),
    group: z.string().nullable(),
    created_at: z.string(),
    read_at: z.string().nullable(),
  })
  .openapi("InboxItem", { example: INBOX_ITEM_EXAMPLE });

const InboxWebhookEventSchema = z
  .object({
    id: z.string().openapi({ example: "evt_2c1d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f", description: "Same on every retry; dedupe on it" }),
    object: z.literal("event"),
    type: z.enum(INBOX_EVENTS),
    created_at: z.string(),
    data: z.object({
      user: z.string(),
      item: InboxItemSchema,
      unread_count: z.number().int().openapi({ description: "The person's unread items when the event happened" }),
    }),
  })
  .openapi("InboxWebhookEvent", {
    description:
      "POSTed to the status webhook URL of the front app (every enabled app with an active inbox:proxy key) when an inbox " +
      "item is created or read. Signed like WebhookEvent.",
  });

const sendScopeError = {
  403: problemResponse("The key lacks messages:send", [
    ["insufficient_scope", 'This key or token lacks the "messages:send" scope.', { required_scope: "messages:send" }],
  ]),
};

const notificationSendRoute = createRoute({
  method: "post",
  path: "/v1/notifications",
  tags: ["notifications"],
  summary: "Send a notification to a person",
  description:
    "Push and an inbox item for a person; an approval (approval: true) also goes by WhatsApp, with the SMS fallback, and " +
    "its push has urgency high. The inbox item is always created: a person with no push device, no contact, or (for an " +
    "approval) no phone is accepted with those channels skipped (reason no_push_device, no_contact, no_address). No email. The same " +
    "Idempotency-Key and body return the original notification with `Idempotent-Replayed: true`.",
  security: [{ bearer: [] }],
  request: {
    headers: z.object({
      "idempotency-key": z.string().min(1).max(200).optional().openapi({ description: "Repeat a request safely", example: "helpdesk-notif-48211" }),
    }),
    body: {
      required: true,
      content: {
        "application/json": {
          schema: NotificationBody,
          examples: {
            update: {
              summary: "An update: push and inbox",
              value: {
                to: { user: "3f1c2b9e-0000-4000-8000-0000000000c1" },
                kind: "ticket_updated",
                title: "Ticket updated",
                text: "Ticket 42 was updated: the printer on floor 2 is fixed.",
                link: "https://helpdesk.example.com/tickets/42",
                group: "ticket-42",
              },
            },
            approval: {
              summary: "An approval: WhatsApp, push (urgency high) and inbox",
              value: {
                to: { user: "3f1c2b9e-0000-4000-8000-0000000000c1" },
                approval: true,
                kind: "approval_needed",
                title: "Approval needed",
                text: "Alex asked for a new laptop.",
                link: "https://helpdesk.example.com/requests/7",
              },
            },
          },
        },
      },
    },
  },
  responses: {
    202: {
      description: "Accepted and queued (or a replay of an earlier request with the same Idempotency-Key)",
      headers: {
        ...rateLimitResponseHeaders,
        Location: { description: "URL of the notification", schema: { type: "string" as const } },
        "Idempotent-Replayed": { description: "true when this is a replay", schema: { type: "string" as const } },
      },
      content: { "application/json": { schema: NotificationSchema } },
    },
    400: problemResponse("Missing or malformed fields", [
      ["validation_failed", "body.kind: Required.", { errors: [{ field: "body.kind", code: "invalid_type", message: "Required." }] }],
    ]),
    ...commonErrors,
    ...sendScopeError,
    409: problemResponse("Idempotency-Key reused with a different body", [
      ["idempotency_conflict", 'Idempotency-Key "helpdesk-notif-48211" was already used for message 6f1c2b9e-3a7d-4c1e-9b0a-5d2e8f4a1c3b with a different request body.'],
    ]),
    422: problemResponse("Link not on the app's link origin", [
      ["link_not_allowed", 'The link must be on https://helpdesk.example.com, the link origin of app "helpdesk".'],
    ]),
  },
});

const notificationGetRoute = createRoute({
  method: "get",
  path: "/v1/notifications/{id}",
  tags: ["notifications"],
  summary: "Get a notification",
  description: "The notification with its current status, as POST /v1/notifications answered it. Full channel details: GET /v1/messages/{id}.",
  security: [{ bearer: [] }],
  request: { params: z.object({ id: z.uuid() }) },
  responses: {
    200: { description: "The notification", headers: rateLimitResponseHeaders, content: { "application/json": { schema: NotificationSchema } } },
    ...commonErrors,
    403: problemResponse("The key lacks messages:read", [
      ["insufficient_scope", 'This key or token lacks the "messages:read" scope.', { required_scope: "messages:read" }],
    ]),
    404: problemResponse("No such notification for this app", [["not_found", "Notification 6f1c2b9e-3a7d-4c1e-9b0a-5d2e8f4a1c3b not found for this app."]]),
  },
});

const notificationReadRoute = createRoute({
  method: "post",
  path: "/v1/notifications/{id}/read",
  tags: ["notifications"],
  summary: "Mark a notification read",
  description:
    "The sending app marks the person's inbox item read when they act in the app itself (approve, open the record). " +
    "Safe to repeat (keeps the first read_at). No body.",
  security: [{ bearer: [] }],
  request: { params: z.object({ id: z.uuid() }) },
  responses: {
    200: { description: "The notification, read", headers: rateLimitResponseHeaders, content: { "application/json": { schema: NotificationSchema } } },
    ...commonErrors,
    ...sendScopeError,
    404: problemResponse("No such notification for this app", [["not_found", "Notification 6f1c2b9e-3a7d-4c1e-9b0a-5d2e8f4a1c3b not found for this app."]]),
  },
});

const notificationGroupReadRoute = createRoute({
  method: "post",
  path: "/v1/notifications/read",
  tags: ["notifications"],
  summary: "Mark a group of notifications read",
  description:
    "The sending app marks all of a person's unread inbox items from this app with this group read, e.g. when the person " +
    "reads a conversation in the app. Only this app's items are touched; one inbox.read webhook goes to the front app per " +
    "item marked. Safe to repeat (a repeat marks 0).",
  security: [{ bearer: [] }],
  request: {
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z
            .object({
              user: EntraOidField.openapi({ description: "Entra object id of the person", example: "3f1c2b9e-0000-4000-8000-0000000000c1" }),
              group: z
                .string()
                .trim()
                .min(1)
                .max(100)
                .openapi({ description: "The group the notifications were sent with", example: "conversation-42" }),
            })
            .openapi("NotificationGroupRead"),
        },
      },
    },
  },
  responses: {
    200: {
      description: "How many items were marked read (0 when none were unread)",
      headers: rateLimitResponseHeaders,
      content: { "application/json": { schema: z.object({ marked: z.number().int() }).openapi("NotificationGroupReadResult") } },
    },
    400: problemResponse("user or group missing, or user not a GUID", [
      ["validation_failed", "body.group: Required.", { errors: [{ field: "body.group", code: "invalid_type", message: "Required." }] }],
    ]),
    ...commonErrors,
    ...sendScopeError,
  },
});

const inboxScopeError = {
  403: problemResponse("The key lacks inbox:proxy", [
    ["insufficient_scope", 'This key or token lacks the "inbox:proxy" scope.', { required_scope: "inbox:proxy" }],
  ]),
};

/** Query flag: "1"/"true" on, "0"/"false"/absent off. */
const flag = z
  .enum(["0", "1", "true", "false"])
  .optional()
  .transform((v) => v === "1" || v === "true");

const inboxListRoute = createRoute({
  method: "get",
  path: "/v1/inbox",
  tags: ["inbox"],
  summary: "A person's inbox",
  description:
    "Newest first, paginated with next_cursor. unread_count counts all the person's unread items (ignoring app, approval " +
    "and cursor), for the badge.",
  security: [{ bearer: [] }],
  request: {
    query: z.object({
      user: EntraOidField.openapi({ description: "Entra object id of the person" }),
      limit: z.coerce.number().int().min(1).max(100).default(30).openapi({ description: "1-100, default 30" }),
      cursor: z.string().max(500).optional().openapi({ description: "next_cursor of the previous page" }),
      unread: flag.openapi({ type: "string", enum: ["0", "1"], description: "1: unread items only" }),
      app: z.string().max(32).optional().openapi({ description: "Only this app's items" }),
      approval: flag.openapi({ type: "string", enum: ["0", "1"], description: "1: approvals only" }),
    }),
  },
  responses: {
    200: {
      description: "A page of items",
      headers: rateLimitResponseHeaders,
      content: {
        "application/json": {
          schema: z
            .object({
              items: z.array(InboxItemSchema),
              unread_count: z.number().int(),
              next_cursor: z.string().nullable().openapi({ description: "Null on the last page" }),
            })
            .openapi("InboxPage"),
        },
      },
    },
    400: problemResponse("user missing or not a GUID, or a cursor RelayBoss did not give out", [
      ["validation_failed", "query.user: Required.", { errors: [{ field: "query.user", code: "invalid_type", message: "Required." }] }],
      ["invalid_cursor", "The cursor is not one RelayBoss gave out."],
    ]),
    ...commonErrors,
    ...inboxScopeError,
  },
});

const InboxUserBody = z.object({
  user: EntraOidField.openapi({ description: "Entra object id of the person", example: "3f1c2b9e-0000-4000-8000-0000000000c1" }),
});

const inboxReadRoute = createRoute({
  method: "post",
  path: "/v1/inbox/{id}/read",
  tags: ["inbox"],
  summary: "Mark an inbox item read",
  description: "Safe to repeat (keeps the first read_at).",
  security: [{ bearer: [] }],
  request: {
    params: z.object({ id: z.uuid() }),
    body: { required: true, content: { "application/json": { schema: InboxUserBody.openapi("InboxRead") } } },
  },
  responses: {
    200: {
      description: "The item, read, and the person's unread count",
      headers: rateLimitResponseHeaders,
      content: { "application/json": { schema: z.object({ item: InboxItemSchema, unread_count: z.number().int() }).openapi("InboxReadResult") } },
    },
    400: problemResponse("user missing or not a GUID", [
      ["validation_failed", "body.user: Required.", { errors: [{ field: "body.user", code: "invalid_type", message: "Required." }] }],
    ]),
    ...commonErrors,
    ...inboxScopeError,
    404: problemResponse("The item is not this person's", [["not_found", "Inbox item c0a8012e-7f3b-4b6e-9d21-2f6a3e9b7c10 not found for this person."]]),
  },
});

const inboxReadAllRoute = createRoute({
  method: "post",
  path: "/v1/inbox/read-all",
  tags: ["inbox"],
  summary: "Mark all of a person's inbox read",
  description: "All unread items, or only one app's (app).",
  security: [{ bearer: [] }],
  request: {
    body: {
      required: true,
      content: {
        "application/json": {
          schema: InboxUserBody.extend({ app: z.string().max(32).optional().openapi({ description: "Only this app's items" }) }).openapi("InboxReadAll"),
        },
      },
    },
  },
  responses: {
    200: {
      description: "How many were marked, and the person's unread count",
      headers: rateLimitResponseHeaders,
      content: { "application/json": { schema: z.object({ marked: z.number().int(), unread_count: z.number().int() }).openapi("InboxReadAllResult") } },
    },
    400: problemResponse("user missing or not a GUID", [
      ["validation_failed", "body.user: Required.", { errors: [{ field: "body.user", code: "invalid_type", message: "Required." }] }],
    ]),
    ...commonErrors,
    ...inboxScopeError,
  },
});

/** 415 unless the request's Content-Type is one of `types`. */
function requireContentType(types: string[], detail: string): MiddlewareHandler {
  return async (c, next) => {
    const ct = (c.req.header("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    if (!types.includes(ct)) throw new ApiError(415, "unsupported_media_type", detail, { accepted: types });
    await next();
  };
}

function limitBody(maxSize: number, what: string): MiddlewareHandler {
  return bodyLimit({
    maxSize,
    onError: () => {
      throw new ApiError(413, "payload_too_large", `${what} is larger than ${maxSize} bytes.`, { max_bytes: maxSize });
    },
  });
}

export function v1Routes(deps: Deps) {
  const app = new OpenAPIHono<AppEnv>({ defaultHook: zodHook });

  app.use("/v1/*", appAuth(deps));
  // Scope and content checks run as middleware so they come before the route's validators (403/415, not 400).
  app.on("POST", "/v1/messages", requireApiScope("messages:send"));
  app.on("GET", "/v1/messages/:id", requireApiScope("messages:read"));
  app.on("POST", "/v1/attachments", requireApiScope("attachments:write"));
  app.on("GET", "/v1/opt-outs", requireApiScope("opt-outs:read"));
  app.on(["POST", "DELETE"], ["/v1/opt-outs", "/v1/opt-outs/:id"], requireApiScope("opt-outs:write"));
  app.on(["GET", "POST", "DELETE"], ["/v1/devices", "/v1/devices/*", "/v1/push/public-key"], requireApiScope("inbox:proxy"));
  app.on(["GET", "POST"], ["/v1/inbox", "/v1/inbox/*"], requireApiScope("inbox:proxy"));
  // The sending app marks its own notification read with messages:send; it never needs inbox:proxy.
  app.on("POST", ["/v1/notifications", "/v1/notifications/read", "/v1/notifications/:id/read"], requireApiScope("messages:send"));
  app.on("GET", "/v1/notifications/:id", requireApiScope("messages:read"));
  app.on(
    "POST",
    ["/v1/notifications", "/v1/notifications/read", "/v1/inbox/read-all", "/v1/inbox/:id/read"],
    requireContentType(["application/json"], 'Send the body as JSON with "Content-Type: application/json".'),
    limitBody(64 * 1024, "The request body"),
  );
  app.on(
    "POST",
    ["/v1/devices", "/v1/devices/unregister"],
    requireContentType(["application/json"], 'Send the body as JSON with "Content-Type: application/json".'),
    limitBody(16 * 1024, "The request body"),
  );
  app.on(
    "POST",
    "/v1/opt-outs",
    requireContentType(["application/json"], 'Send the body as JSON with "Content-Type: application/json".'),
    limitBody(64 * 1024, "The request body"),
  );
  app.on(
    "POST",
    "/v1/messages",
    requireContentType(["application/json"], 'Send the body as JSON with "Content-Type: application/json".'),
    limitBody(JSON_BODY_LIMIT, "The request body"),
  );
  app.on(
    "POST",
    "/v1/attachments",
    requireContentType(
      ["multipart/form-data", "application/json"],
      'Upload the file as multipart/form-data (field "file") or send JSON {"url": ...}.',
    ),
    limitBody(deps.config.ATTACHMENT_MAX_BYTES + 64 * 1024, "The attachment"),
  );

  app.openapi(sendRoute, async (c) => {
    const body = c.req.valid("json");
    const headers = c.req.valid("header");
    const { view, created } = await createMessage(
      deps,
      c.var.app,
      { ...body, idempotencyKey: headers["idempotency-key"] },
      { allowedChannels: c.var.apiKey.allowedChannels, apiKeyId: c.var.apiKey.id },
    );
    c.header("location", view.links.self);
    if (!created) c.header("idempotent-replayed", "true");
    return c.json(view, 202);
  });

  app.openapi(getRoute, async (c) => {
    const { id } = c.req.valid("param");
    const full = await getMessage(deps, id, c.var.app.id);
    if (!full) throw new ApiError(404, "not_found", `Message ${id} not found for this app.`);
    return c.json(viewMessage(deps, full), 200);
  });

  app.openapi(uploadRoute, async (c) => {
    const contentType = c.req.header("content-type") ?? "";
    let file: { data: Uint8Array; contentType: string; filename: string };
    if (contentType.includes("application/json")) {
      const parsed = z.object({ url: z.url(), filename: z.string().max(200).optional() }).safeParse(await c.req.json());
      if (!parsed.success) throw validationError(parsed.error, "body");
      const { url, filename } = parsed.data;
      try {
        const fetched = await fetchAttachment(url, {
          allowedHosts: parseAllowedHosts(deps.config.ATTACHMENT_URL_ALLOWED_HOSTS),
          maxBytes: deps.config.ATTACHMENT_MAX_BYTES,
        });
        file = { ...fetched, filename: filename ?? fetched.filename };
      } catch (err) {
        if (err instanceof UrlFetchError) {
          if (err.status === 413) throw new ApiError(413, "payload_too_large", err.message, { max_bytes: deps.config.ATTACHMENT_MAX_BYTES });
          throw new ApiError(err.status === 502 ? 502 : 400, "fetch_failed", err.message, { url });
        }
        throw err;
      }
    } else {
      const form = await c.req.parseBody();
      const f = form.file;
      if (!(f instanceof File)) {
        throw new ApiError(400, "validation_failed", 'body.file: Required (multipart field "file").', {
          errors: [{ field: "body.file", code: "required", message: "Required." }],
        });
      }
      if (f.size > deps.config.ATTACHMENT_MAX_BYTES) {
        throw new ApiError(413, "payload_too_large", `The attachment is larger than ${deps.config.ATTACHMENT_MAX_BYTES} bytes.`, {
          max_bytes: deps.config.ATTACHMENT_MAX_BYTES,
        });
      }
      file = { data: new Uint8Array(await f.arrayBuffer()), contentType: f.type || "application/octet-stream", filename: f.name };
    }
    const row = await storeAttachment(deps, { appId: c.var.app.id, ...file });
    return c.json(
      {
        id: row.id,
        filename: row.filename,
        content_type: row.contentType,
        size: row.size,
        sha256: row.sha256,
        expires_at: row.expiresAt.toISOString(),
      },
      201,
    );
  });

  app.openapi(optOutListRoute, async (c) => {
    const q = c.req.valid("query");
    // An exact recipient is normalized like the send API; its kind comes from the query or from the value.
    const kind = q.kind ?? (q.value ? (q.value.includes("@") ? "email" : "phone") : undefined);
    const value = q.value && kind ? normaliseOptOut(deps, kind, q.value) : undefined;
    return c.json({ items: await listOptOuts(deps, { app: c.var.app.id, kind, value, channel: q.channel }) }, 200);
  });

  app.openapi(optOutCreateRoute, async (c) => {
    const body = c.req.valid("json");
    const { optOut, created } = await addOptOut(deps, { ...body, appId: c.var.app.id, source: "app" });
    return created ? c.json(optOut, 201) : c.json(optOut, 200);
  });

  app.openapi(optOutDeleteRoute, async (c) => {
    const { id } = c.req.valid("param");
    const removed = await removeOptOutById(deps, id, c.var.app.id);
    if (!removed) throw new ApiError(404, "not_found", `Opt-out ${id} not found for this app.`);
    return c.json(removed, 200);
  });

  const pushOn = () => {
    if (!deps.providers.push) throw new ApiError(409, "push_not_configured", "Push notifications are not configured (PUSH_PROVIDER=none).");
    return deps.providers.push;
  };

  app.openapi(pushPublicKeyRoute, async (c) => c.json({ public_key: pushOn().publicKey }, 200));

  app.openapi(deviceRegisterRoute, async (c) => {
    pushOn();
    const { device, created } = await registerDevice(deps, c.var.app.id, c.req.valid("json"));
    return created ? c.json(device, 201) : c.json(device, 200);
  });

  app.openapi(deviceListRoute, async (c) => c.json({ items: await listDevices(deps, c.req.valid("query").user) }, 200));

  app.openapi(deviceDeleteRoute, async (c) => {
    const { id } = c.req.valid("param");
    const removed = await removeDevice(deps, id);
    if (!removed) throw new ApiError(404, "not_found", `Device ${id} not found.`);
    return c.json(removed, 200);
  });

  app.openapi(deviceUnregisterRoute, async (c) => {
    const removed = await removeDeviceByEndpoint(deps, c.req.valid("json").endpoint.trim());
    if (!removed) throw new ApiError(404, "not_found", "No device has this endpoint.");
    return c.json(removed, 200);
  });

  app.openapi(notificationSendRoute, async (c) => {
    const body = c.req.valid("json");
    const headers = c.req.valid("header");
    const { view, created } = await createNotification(
      deps,
      c.var.app,
      { ...body, idempotencyKey: headers["idempotency-key"] },
      { allowedChannels: c.var.apiKey.allowedChannels, apiKeyId: c.var.apiKey.id },
    );
    c.header("location", view.links.self);
    if (!created) c.header("idempotent-replayed", "true");
    return c.json(view, 202);
  });

  app.openapi(notificationGetRoute, async (c) => {
    const { id } = c.req.valid("param");
    const view = await getNotification(deps, id, c.var.app.id);
    if (!view) throw new ApiError(404, "not_found", `Notification ${id} not found for this app.`);
    return c.json(view, 200);
  });

  app.openapi(notificationGroupReadRoute, async (c) => {
    const { user, group } = c.req.valid("json");
    return c.json(await markNotificationGroupRead(deps, c.var.app.id, user, group), 200);
  });

  app.openapi(notificationReadRoute, async (c) => {
    const { id } = c.req.valid("param");
    const view = await markNotificationRead(deps, id, c.var.app.id);
    if (!view) throw new ApiError(404, "not_found", `Notification ${id} not found for this app.`);
    return c.json(view, 200);
  });

  app.openapi(inboxListRoute, async (c) => c.json(await listInbox(deps, c.req.valid("query")), 200));

  app.openapi(inboxReadRoute, async (c) => {
    const { id } = c.req.valid("param");
    const out = await markRead(deps, id, c.req.valid("json").user);
    if (!out) throw new ApiError(404, "not_found", `Inbox item ${id} not found for this person.`);
    return c.json(out, 200);
  });

  app.openapi(inboxReadAllRoute, async (c) => {
    const { user, app: appId } = c.req.valid("json");
    return c.json(await markAllRead(deps, user, appId), 200);
  });

  app.openAPIRegistry.registerComponent("securitySchemes", "bearer", {
    type: "http",
    scheme: "bearer",
    description:
      "App API key (rb_<app>_...). Scopes: messages:send, messages:read, attachments:write, opt-outs:read, opt-outs:write, inbox:proxy (push devices and people's inboxes: only for the app that fronts people; never given by default).",
  });
  app.openAPIRegistry.register("WebhookEvent", WebhookEventSchema);
  app.openAPIRegistry.register("InboxWebhookEvent", InboxWebhookEventSchema);

  return app;
}

export const OPENAPI_INFO = {
  openapi: "3.1.0",
  info: {
    title: "RelayBoss API",
    version: "0.3.0",
    description:
      "Send WhatsApp, SMS, email and web push notifications through one API.\n\n" +
      "Every error is `application/problem+json` (RFC 9457) with a stable `code`, a `hint` and the `request_id`; " +
      `see the [error catalogue](${ERROR_DOCS_URL}). ` +
      "Every response carries `X-Request-Id`; authenticated responses carry `RateLimit-*` headers.",
    license: { name: "Apache-2.0", identifier: "Apache-2.0" },
  },
};
