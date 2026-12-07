import type { Channel, DeliveryStatus } from "./types";

export type RequestedChannels = "auto" | Channel[];

export type SkipReason =
  | "no_address"
  | "no_template_variant"
  | "opted_out"
  | "not_on_whatsapp";

export interface PlanInput {
  requested: RequestedChannels;
  phone?: string | null;
  email?: string | null;
  /** Channels that have a template variant in the requested language. */
  variants: ReadonlySet<Channel>;
  optedOut: { phone: boolean; email: boolean };
  /** Cached WhatsApp lookup: true/false, or null when unknown or stale. */
  onWhatsapp: boolean | null;
}

export interface PlannedDelivery {
  channel: Channel;
  status: "pending" | "skipped";
  reason?: SkipReason;
}

export interface Plan {
  deliveries: PlannedDelivery[];
  /** Auto mode: send SMS when WhatsApp is not delivered in time or fails. */
  smsFallback: boolean;
}

function addressFor(channel: Channel, input: PlanInput): string | null | undefined {
  return channel === "email" ? input.email : input.phone;
}

function optedOutFor(channel: Channel, input: PlanInput): boolean {
  return channel === "email" ? input.optedOut.email : input.optedOut.phone;
}

function planExplicit(channel: Channel, input: PlanInput): PlannedDelivery {
  if (!addressFor(channel, input)) return { channel, status: "skipped", reason: "no_address" };
  if (!input.variants.has(channel)) return { channel, status: "skipped", reason: "no_template_variant" };
  if (optedOutFor(channel, input)) return { channel, status: "skipped", reason: "opted_out" };
  return { channel, status: "pending" };
}

/**
 * Decide which channels a message goes out on.
 *
 * auto: a phone on WhatsApp gets WhatsApp (with SMS as a timed fallback);
 * a phone known not to be on WhatsApp gets SMS; an email address gets email
 * when the template has an email variant. Explicit channel lists are honoured
 * as given. Opt-outs are respected on every channel.
 */
export function planDeliveries(input: PlanInput): Plan {
  if (input.requested !== "auto") {
    const unique = [...new Set(input.requested)];
    return { deliveries: unique.map((c) => planExplicit(c, input)), smsFallback: false };
  }

  const deliveries: PlannedDelivery[] = [];
  let smsFallback = false;

  if (input.phone) {
    if (input.optedOut.phone) {
      deliveries.push({ channel: "sms", status: "skipped", reason: "opted_out" });
    } else {
      const canWhatsapp = input.variants.has("whatsapp") && input.onWhatsapp !== false;
      const canSms = input.variants.has("sms");
      if (canWhatsapp) {
        deliveries.push({ channel: "whatsapp", status: "pending" });
        smsFallback = canSms;
      } else if (canSms) {
        deliveries.push({ channel: "sms", status: "pending" });
      } else {
        deliveries.push({ channel: "sms", status: "skipped", reason: "no_template_variant" });
      }
    }
  }

  if (input.email && input.variants.has("email")) {
    deliveries.push(
      input.optedOut.email
        ? { channel: "email", status: "skipped", reason: "opted_out" }
        : { channel: "email", status: "pending" },
    );
  }

  return { deliveries, smsFallback };
}

/** Should the SMS fallback fire for a WhatsApp delivery in this state? */
export function needsSmsFallback(whatsappStatus: DeliveryStatus): boolean {
  return whatsappStatus !== "delivered" && whatsappStatus !== "read";
}

/** Is a cached WhatsApp lookup still fresh? */
export function isLookupFresh(checkedAt: Date, now: Date, maxAgeDays: number): boolean {
  return now.getTime() - checkedAt.getTime() < maxAgeDays * 24 * 60 * 60 * 1000;
}
