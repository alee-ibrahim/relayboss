export const CHANNELS = ["whatsapp", "sms", "email", "push"] as const;
export type Channel = (typeof CHANNELS)[number];

/**
 * Channels addressed by a phone number or an email address: the ones opt-outs and opt-out locks apply to. Push is
 * addressed to a person's registered devices (by Entra object id); removing the device is how a person stops it.
 */
export const ADDRESS_CHANNELS = ["whatsapp", "sms", "email"] as const;
export type AddressChannel = (typeof ADDRESS_CHANNELS)[number];

export const LANGS = ["dv", "en"] as const;
export type Lang = (typeof LANGS)[number];

/** Status of one delivery attempt on one channel. */
export const DELIVERY_STATUSES = [
  "pending",
  "sent",
  "delivered",
  "read",
  "failed",
  "skipped",
  "cancelled",
] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

/**
 * Status as the public API reports it, the same for every provider and for both a channel and a whole message:
 * queued -> sending -> sent -> delivered -> read, or failed / skipped / cancelled.
 * `fallback_scheduled` is the SMS held back until WhatsApp is delivered or fails.
 */
export const PUBLIC_STATUSES = [
  "queued",
  "sending",
  "sent",
  "delivered",
  "read",
  "failed",
  "fallback_scheduled",
  "skipped",
  "cancelled",
] as const;
export type PublicStatus = (typeof PUBLIC_STATUSES)[number];

/** A delivery's internal status in public terms (`pending` splits into queued / sending by attempts made). */
export function publicStatus(status: DeliveryStatus, attempts = 0): PublicStatus {
  if (status === "pending") return attempts > 0 ? "sending" : "queued";
  return status;
}

const PUBLIC_RANK: Partial<Record<PublicStatus, number>> = {
  queued: 1,
  fallback_scheduled: 1,
  sending: 2,
  sent: 3,
  delivered: 4,
  read: 5,
};

/**
 * Overall message status from its live channels (superseded WhatsApp deliveries excluded): the furthest any
 * channel got (read > delivered > sent > sending > queued). Failed only when every live channel failed;
 * skipped/cancelled only when nothing was attempted.
 */
export function overallStatus(statuses: PublicStatus[]): PublicStatus {
  const live = statuses.filter((s) => s !== "skipped" && s !== "cancelled");
  if (live.length === 0) return statuses.includes("cancelled") ? "cancelled" : "skipped";
  let best: PublicStatus | null = null;
  for (const s of live) {
    const r = PUBLIC_RANK[s];
    if (r !== undefined && (best === null || r > PUBLIC_RANK[best]!)) best = s;
  }
  if (best === null) return "failed";
  return best === "fallback_scheduled" ? "queued" : best;
}

/** Aggregate status of a message across its deliveries. */
export const MESSAGE_STATUSES = ["queued", "sending", "sent", "delivered", "partial", "failed"] as const;
export type MessageStatus = (typeof MESSAGE_STATUSES)[number];

export const FINAL_DELIVERY_STATUSES: readonly DeliveryStatus[] = [
  "delivered",
  "read",
  "failed",
  "skipped",
  "cancelled",
];

const RANK: Record<DeliveryStatus, number> = {
  pending: 0,
  sent: 1,
  delivered: 2,
  read: 3,
  failed: 4,
  skipped: 4,
  cancelled: 4,
};

/**
 * Provider callbacks can arrive out of order (a "delivered" after a "read").
 * Only move forward: pending -> sent -> delivered -> read. Failures always win
 * unless the delivery already reached the recipient.
 */
export function nextDeliveryStatus(current: DeliveryStatus, incoming: DeliveryStatus): DeliveryStatus {
  if (current === incoming) return current;
  if (current === "failed" || current === "skipped" || current === "cancelled") return current;
  if (incoming === "failed") return current === "delivered" || current === "read" ? current : "failed";
  return RANK[incoming] > RANK[current] ? incoming : current;
}

/**
 * Roll the deliveries of one message up to a single status. Skipped deliveries are ignored.
 * queued: nothing handed over yet; sending: some deliveries still waiting to be handed over; sent: every delivery
 * was handed to its provider and none failed, but not all are confirmed delivered (email waits here for its
 * Cloudflare delivery event, or stays here when delivery events are not set up); delivered: all delivered or read;
 * partial: some failed, others got through; failed: all failed.
 */
export function aggregateMessageStatus(statuses: DeliveryStatus[]): MessageStatus {
  const relevant = statuses.filter((s) => s !== "skipped" && s !== "cancelled");
  if (relevant.length === 0) return "failed";
  const ok = relevant.filter((s) => s === "delivered" || s === "read").length;
  const failed = relevant.filter((s) => s === "failed").length;
  const sent = relevant.filter((s) => s === "sent").length;
  const pending = relevant.length - ok - failed - sent;
  if (pending > 0) return sent > 0 || ok > 0 ? "sending" : "queued";
  if (ok === relevant.length) return "delivered";
  if (failed === 0) return "sent";
  if (ok > 0 || sent > 0) return "partial";
  return "failed";
}
