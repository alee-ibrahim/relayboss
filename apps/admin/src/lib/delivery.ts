import type { ChannelStats } from "@/lib/api";

/**
 * Delivery rate across channels: delivered (or read) over the deliveries a provider has answered for (sent,
 * delivered, read or failed). Pending, skipped and cancelled deliveries are left out; "sent" (accepted, no receipt
 * yet, e.g. email before its delivery event) is in the base but is neither delivered nor failed.
 */
export function deliveryTotals(stats: ChannelStats | undefined) {
  if (!stats) return null;
  const sum = (k: "delivered" | "accepted" | "settled" | "failed") => stats.channels.reduce((n, c) => n + c[k], 0);
  const settled = sum("settled");
  const delivered = sum("delivered");
  return { delivered, accepted: sum("accepted"), failed: sum("failed"), settled, rate: settled ? delivered / settled : null };
}
