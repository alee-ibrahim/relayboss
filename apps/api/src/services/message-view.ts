import { DELIVERY_ERRORS, isDeliveryErrorCode, type DeliveryErrorCode } from "@relayboss/providers";
import {
  overallStatus,
  publicStatus,
  skipReasonText,
  type Channel,
  type PlanEntry,
  type PublicStatus,
  type SkipReason,
} from "@relayboss/shared";
import type { Config } from "../config";
import type { deliveries, deliveryEvents, messages, MessageSenders } from "../db/schema";
import { emailAddressOf } from "./senders";

type MessageRow = typeof messages.$inferSelect;
type DeliveryRow = typeof deliveries.$inferSelect;
type EventRow = Pick<typeof deliveryEvents.$inferSelect, "deliveryId" | "status" | "detail" | "at">;

export interface ChannelError {
  code: DeliveryErrorCode;
  reason: string;
  /** Sending the same message again later may work. */
  retryable: boolean;
  provider_code: string | number | null;
  provider_message: string | null;
}

export interface TimelineEntry {
  status: PublicStatus;
  at: string;
  note?: string;
}

export interface ChannelView {
  /** Delivery id; null for an SMS fallback that has not been created yet. */
  id: string | null;
  channel: Channel;
  status: PublicStatus;
  sender: string | null;
  provider: string | null;
  provider_message_id: string | null;
  attempts: number;
  /** Why the channel was skipped. */
  skip_reason: { code: string; reason: string } | null;
  /** Why the channel failed, in RelayBoss terms. */
  error: ChannelError | null;
  /** SMS: the WhatsApp delivery it replaced. */
  fallback_for: string | null;
  /** WhatsApp: the SMS delivery that replaced it. */
  replaced_by: string | null;
  /** fallback_scheduled: when the SMS goes out unless WhatsApp is delivered first (null until WhatsApp is sent). */
  scheduled_at: string | null;
  timestamps: Partial<Record<"queued_at" | "sent_at" | "delivered_at" | "read_at" | "failed_at" | "skipped_at" | "cancelled_at", string>>;
  timeline: TimelineEntry[];
  /** The provider's own last response / status, verbatim. Not normalized; for debugging only. */
  provider_response: Record<string, unknown> | null;
}

export interface MessageView {
  id: string;
  object: "message";
  app: string;
  /** The email subject, when there was one (null once redacted). */
  subject: string | null;
  status: PublicStatus;
  /** Recipient as normalized; `user` is the Entra object id when the app sent `to.user`. */
  to: { phone: string | null; email: string | null; user: string | null };
  /** Routing decision per channel with its reason; `sender` on channels that send. */
  plan: Array<PlanEntry & { sender?: string | null }>;
  channels: ChannelView[];
  created_at: string;
  updated_at: string;
  links: { self: string };
}

type SenderConfig = Pick<Config, "EMAIL_FROM" | "MSGOWL_SENDER_ID" | "META_PHONE_NUMBER_ID" | "EVOLUTION_INSTANCE" | "WHATSAPP_PROVIDER">;

/** The sender a channel uses: the message's resolved sender, else the global default. */
export function senderFor(channel: Channel, senders: MessageSenders, config: Partial<SenderConfig>): string | null {
  if (channel === "email") return senders.email?.address ?? (config.EMAIL_FROM ? (emailAddressOf(config.EMAIL_FROM) ?? config.EMAIL_FROM) : null);
  if (channel === "sms") return senders.sms ?? config.MSGOWL_SENDER_ID ?? null;
  if (channel === "push") return null;
  return (
    senders.whatsapp ?? (config.WHATSAPP_PROVIDER === "meta" ? config.META_PHONE_NUMBER_ID : config.EVOLUTION_INSTANCE) ?? null
  );
}

function channelError(d: DeliveryRow): ChannelError | null {
  if (d.status !== "failed") return null;
  const stored = (d.providerResponse as { error?: unknown } | null)?.error;
  const s = stored && typeof stored === "object" ? (stored as Partial<ChannelError>) : {};
  const raw = d.errorCode ?? s.code;
  const code: DeliveryErrorCode = isDeliveryErrorCode(raw) ? raw : "unknown_provider_error";
  const info = DELIVERY_ERRORS[code];
  return {
    code,
    reason: d.error ?? s.reason ?? info.reason,
    retryable: typeof s.retryable === "boolean" ? s.retryable : info.retryable,
    provider_code: s.provider_code ?? null,
    provider_message: s.provider_message ?? null,
  };
}

const TS_KEY: Partial<Record<PublicStatus, keyof ChannelView["timestamps"]>> = {
  queued: "queued_at",
  sent: "sent_at",
  delivered: "delivered_at",
  read: "read_at",
  failed: "failed_at",
  skipped: "skipped_at",
  cancelled: "cancelled_at",
};

function timelineFor(d: DeliveryRow, events: EventRow[]): TimelineEntry[] {
  const out: TimelineEntry[] = [];
  for (const e of events) {
    const detail = (e.detail ?? {}) as Record<string, unknown>;
    const status = publicStatus(e.status as DeliveryRow["status"], 0);
    const entry: TimelineEntry = { status, at: e.at.toISOString() };
    if (detail.fallback === "sms") entry.note = "Handed over to SMS.";
    else if (detail.fallback_for) entry.note = "SMS fallback created.";
    else if (detail.sms_fallback === "skipped" && detail.reason === "whatsapp_confirmed") {
      entry.note = "No receipt yet; backup SMS skipped because an admin marked this number WhatsApp confirmed.";
    }
    else if (status === "failed" && detail.error && typeof detail.error === "object") {
      entry.note = String((detail.error as { reason?: unknown }).reason ?? "");
    } else if (status === "skipped" && typeof detail.reason === "string") {
      const downSince = typeof detail.down_since === "string" ? new Date(detail.down_since) : null;
      entry.note = skipReasonText(d.channel, detail.reason as SkipReason, { downSince });
    }
    out.push(entry);
  }
  if (out.length === 0) out.push({ status: "queued", at: d.createdAt.toISOString() });
  return out;
}

function channelView(
  d: DeliveryRow,
  m: MessageRow,
  events: EventRow[],
  links: { fallbackFor: string | null },
  config: Partial<SenderConfig>,
): ChannelView {
  const timeline = timelineFor(d, events);
  const timestamps: ChannelView["timestamps"] = {};
  for (const t of timeline) {
    const key = TS_KEY[t.status];
    if (key && !timestamps[key]) timestamps[key] = t.at;
  }
  if (d.sentAt && !timestamps.sent_at) timestamps.sent_at = d.sentAt.toISOString();
  if (d.deliveredAt && !timestamps.delivered_at && d.status !== "read") timestamps.delivered_at = d.deliveredAt.toISOString();
  return {
    id: d.id,
    channel: d.channel,
    status: publicStatus(d.status, d.attempts),
    sender: senderFor(d.channel, m.senders, config),
    provider: d.provider,
    provider_message_id: d.providerMessageId,
    attempts: d.attempts,
    skip_reason:
      d.status === "skipped" && d.reason
        ? { code: d.reason, reason: skipReasonText(d.channel, d.reason as SkipReason) }
        : null,
    error: channelError(d),
    fallback_for: links.fallbackFor,
    replaced_by: d.supersededBy,
    scheduled_at: null,
    timestamps,
    timeline,
    provider_response: d.providerResponse ?? null,
  };
}

/** The SMS fallback while it is only planned: scheduled, or no longer needed once WhatsApp got through. */
function fallbackPlaceholder(wa: DeliveryRow, m: MessageRow, config: Partial<SenderConfig> & { SMS_FALLBACK_MINUTES: number }): ChannelView | null {
  const base: Omit<ChannelView, "status" | "skip_reason" | "scheduled_at" | "timeline" | "timestamps"> = {
    id: null,
    channel: "sms",
    sender: senderFor("sms", m.senders, config),
    provider: null,
    provider_message_id: null,
    attempts: 0,
    error: null,
    fallback_for: wa.id,
    replaced_by: null,
    provider_response: null,
  };
  if (wa.status === "delivered" || wa.status === "read") {
    const at = (wa.deliveredAt ?? wa.updatedAt).toISOString();
    return {
      ...base,
      status: "skipped",
      skip_reason: { code: "whatsapp_delivered", reason: "WhatsApp was delivered, so the SMS fallback was not needed." },
      scheduled_at: null,
      timeline: [{ status: "skipped", at }],
      timestamps: { skipped_at: at },
    };
  }
  if (wa.status === "pending" || wa.status === "sent") {
    const scheduled = wa.sentAt ? new Date(wa.sentAt.getTime() + config.SMS_FALLBACK_MINUTES * 60_000).toISOString() : null;
    return {
      ...base,
      status: "fallback_scheduled",
      skip_reason: null,
      scheduled_at: scheduled,
      timeline: [{ status: "fallback_scheduled", at: m.createdAt.toISOString() }],
      timestamps: {},
    };
  }
  return null;
}

/**
 * A message as the public API shows it: overall status, the routing plan with reasons, and one entry per channel
 * with a normalized status, error, timestamps and timeline. The same shape is used by POST /v1/messages,
 * GET /v1/messages/{id} and status webhooks.
 */
export function buildMessageView(
  m: MessageRow,
  ds: DeliveryRow[],
  events: EventRow[],
  config: Partial<SenderConfig> & { SMS_FALLBACK_MINUTES: number; PUBLIC_BASE_URL: string },
): MessageView {
  const fallbackFor = new Map(ds.filter((d) => d.supersededBy).map((d) => [d.supersededBy!, d.id]));
  const byDelivery = new Map<string, EventRow[]>();
  for (const e of [...events].sort((a, b) => a.at.getTime() - b.at.getTime())) {
    const list = byDelivery.get(e.deliveryId) ?? [];
    list.push(e);
    byDelivery.set(e.deliveryId, list);
  }
  const channels = ds.map((d) =>
    channelView(d, m, byDelivery.get(d.id) ?? [], { fallbackFor: fallbackFor.get(d.id) ?? null }, config),
  );

  const wa = ds.find((d) => d.channel === "whatsapp" && !d.supersededBy);
  if (m.smsFallback && wa && !ds.some((d) => d.channel === "sms")) {
    const placeholder = fallbackPlaceholder(wa, m, config);
    if (placeholder) channels.push(placeholder);
  }

  const liveStatuses = channels
    .filter((c) => !c.replaced_by && !(c.id === null && c.status === "skipped"))
    .map((c) => c.status);

  // The SMS fallback fired because WhatsApp failed: say what the provider actually answered.
  const waFailed = ds.find((d) => d.channel === "whatsapp" && d.status === "failed" && d.supersededBy);
  const waError = waFailed ? channelError(waFailed) : null;
  const plan = (m.plan ?? []).map((e) => ({
    ...e,
    ...(waError && e.channel === "sms" && e.reason_code === "sms_fallback"
      ? {
          reason_code: "whatsapp_failed" as const,
          reason: `Sent by SMS because WhatsApp failed (${waError.code}): ${waError.reason}`,
          whatsapp_error: waError.code,
        }
      : {}),
    ...(e.decision !== "skip" ? { sender: senderFor(e.channel, m.senders, config) } : {}),
  }));

  return {
    id: m.id,
    object: "message",
    app: m.appId,
    subject: m.content?.subject ?? null,
    status: overallStatus(liveStatuses),
    to: { phone: m.toPhone, email: m.toEmail, user: m.toUser ?? null },
    plan,
    channels,
    created_at: m.createdAt.toISOString(),
    updated_at: m.updatedAt.toISOString(),
    links: { self: `${config.PUBLIC_BASE_URL.replace(/\/+$/, "")}/v1/messages/${m.id}` },
  };
}
