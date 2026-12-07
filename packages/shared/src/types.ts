export const CHANNELS = ["whatsapp", "sms", "email"] as const;
export type Channel = (typeof CHANNELS)[number];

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

/** Aggregate status of a message across its deliveries. */
export const MESSAGE_STATUSES = ["queued", "sending", "delivered", "partial", "failed"] as const;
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

/** Roll the deliveries of one message up to a single status. Skipped deliveries are ignored. */
export function aggregateMessageStatus(statuses: DeliveryStatus[]): MessageStatus {
  const relevant = statuses.filter((s) => s !== "skipped" && s !== "cancelled");
  if (relevant.length === 0) return "failed";
  const ok = relevant.filter((s) => s === "delivered" || s === "read").length;
  const failed = relevant.filter((s) => s === "failed").length;
  const open = relevant.length - ok - failed;
  if (open > 0) return relevant.some((s) => s === "sent") || ok > 0 ? "sending" : "queued";
  if (ok === relevant.length) return "delivered";
  if (ok > 0) return "partial";
  return "failed";
}
