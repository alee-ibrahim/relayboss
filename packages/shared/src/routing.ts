import type { Channel, DeliveryStatus } from "./types";

export type RequestedChannels = "auto" | Channel[];

export type SkipReason =
  | "no_address"
  | "no_content"
  | "opted_out"
  | "not_on_whatsapp"
  | "channel_not_allowed"
  | "provider_not_configured"
  | "whatsapp_disconnected"
  /** Push: the person (to.user) has no registered push device, or none was given. */
  | "no_push_device"
  /** The person (to.user) has no contact, so no phone number or email address (reached by push and inbox only). */
  | "no_contact"
  /** Push: its `ttl` was over before a push service took it. */
  | "expired"
  /** Only on messages from before RelayBoss dropped templates. */
  | "no_template_variant"
  /** Only on messages from before RelayBoss relayed WhatsApp through Meta as given. */
  | "meta_template_required";

export type OptedOut = Record<Channel, boolean>;

export const NOT_OPTED_OUT: OptedOut = Object.freeze({ whatsapp: false, sms: false, email: false, push: false });

export interface PlanInput {
  requested: RequestedChannels;
  phone?: string | null;
  email?: string | null;
  /** Channels the message content can go out on (email needs a subject). */
  withContent: ReadonlySet<Channel>;
  /** Channels the recipient opted out of for this app (app-scoped and global opt-outs combined). */
  optedOut: OptedOut;
  /** Cached WhatsApp lookup: true/false, or null when unknown or stale. */
  onWhatsapp: boolean | null;
  /** Channels the API key may use. Null/undefined = all. */
  allowed?: ReadonlySet<Channel> | null;
  /** Channels with a configured provider. Undefined = all. */
  available?: ReadonlySet<Channel>;
  /**
   * Set while the sending WhatsApp instance is disconnected: when it went down. Auto mode then sends SMS straight
   * away instead of queueing WhatsApp (only when SMS can be used; otherwise WhatsApp is still queued and retried).
   */
  whatsappDownSince?: Date | null;
  /**
   * Push: the Entra object id the message is addressed to (`to.user`) and how many push devices that person has
   * registered. Auto mode adds a push delivery when there is at least one; no user = push is not considered.
   */
  user?: string | null;
  pushDevices?: number;
  /**
   * The person (`user`) has no contact: phone and email channels are skipped with no_contact instead of no_address.
   */
  noContact?: boolean;
  /**
   * Auto mode: without a phone, record WhatsApp as skipped (no_address, or no_contact) instead of leaving it out.
   * Approvals want WhatsApp, so the answer says why it was not used.
   */
  requirePhone?: boolean;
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

function hasAddress(channel: Channel, input: PlanInput): boolean {
  if (channel === "push") return Boolean(input.user) && (input.pushDevices ?? 0) > 0;
  return Boolean(channel === "email" ? input.email : input.phone);
}

function optedOutFor(channel: Channel, input: PlanInput): boolean {
  return input.optedOut[channel];
}

/** Why a channel cannot be used for this message (opt-outs included unless `ignoreOptOut`), or null when it can. */
export function blockReason(channel: Channel, input: PlanInput, ignoreOptOut = false): SkipReason | null {
  if (!hasAddress(channel, input)) return channel === "push" ? "no_push_device" : input.noContact ? "no_contact" : "no_address";
  if (input.allowed && !input.allowed.has(channel)) return "channel_not_allowed";
  if (!input.withContent.has(channel)) return "no_content";
  if (input.available && !input.available.has(channel)) return "provider_not_configured";
  if (!ignoreOptOut && optedOutFor(channel, input)) return "opted_out";
  return null;
}

function usable(channel: Channel, input: PlanInput): boolean {
  return blockReason(channel, input, true) === null;
}

function planExplicit(channel: Channel, input: PlanInput): PlannedDelivery {
  const reason = blockReason(channel, input);
  return reason ? { channel, status: "skipped", reason } : { channel, status: "pending" };
}

/**
 * Decide which channels a message goes out on.
 *
 * auto: a phone on WhatsApp gets WhatsApp (with SMS as a timed fallback);
 * a phone known not to be on WhatsApp gets SMS; an email address gets email
 * when the content has an email subject. Explicit channel lists are honoured
 * as given. Opt-outs are respected on every channel. Channels the API key may
 * not use, or without a configured provider, are treated as unavailable. While the WhatsApp instance is
 * disconnected (`whatsappDownSince`), auto mode skips WhatsApp and sends SMS straight away when it can.
 */
export function planDeliveries(input: PlanInput): Plan {
  if (input.requested !== "auto") {
    const unique = [...new Set(input.requested)];
    return { deliveries: unique.map((c) => planExplicit(c, input)), smsFallback: false };
  }

  const deliveries: PlannedDelivery[] = [];
  let smsFallback = false;

  if (input.phone) {
    // Opt-outs are per channel: opted out of WhatsApp only -> SMS; of SMS only -> WhatsApp without the SMS fallback.
    const canSms = usable("sms", input) && !input.optedOut.sms;
    const waDown = Boolean(input.whatsappDownSince) && canSms;
    const canWhatsapp = usable("whatsapp", input) && !input.optedOut.whatsapp && input.onWhatsapp !== false && !waDown;
    if (canWhatsapp) {
      deliveries.push({ channel: "whatsapp", status: "pending" });
      smsFallback = canSms;
    } else if (canSms) {
      deliveries.push({ channel: "sms", status: "pending" });
    } else {
      deliveries.push({ channel: "sms", status: "skipped", reason: blockReason("sms", input) ?? "no_content" });
    }
  } else if (input.requirePhone) {
    deliveries.push({ channel: "whatsapp", status: "skipped", reason: blockReason("whatsapp", input) ?? "no_address" });
  }

  if (input.email && usable("email", input)) {
    deliveries.push(
      input.optedOut.email
        ? { channel: "email", status: "skipped", reason: "opted_out" }
        : { channel: "email", status: "pending" },
    );
  }

  // Push goes alongside the other channels to every device the person registered.
  if (input.user) {
    const reason = blockReason("push", input);
    deliveries.push(reason ? { channel: "push", status: "skipped", reason } : { channel: "push", status: "pending" });
  }

  return { deliveries, smsFallback };
}

export type PlanDecision = "send" | "fallback" | "skip";

export type PlanReasonCode =
  | SkipReason
  | "requested"
  | "on_whatsapp"
  | "whatsapp_unchecked"
  | "sms_fallback"
  | "sms_instead_of_whatsapp"
  /** The SMS fallback went out because the WhatsApp provider rejected or failed the message (see whatsapp_error). */
  | "whatsapp_failed"
  | "email_given"
  /** Push: the person has registered push devices. */
  | "push_devices";

/** One channel of the routing plan, with the reason for the decision. */
export interface PlanEntry {
  channel: Channel;
  decision: PlanDecision;
  reason_code: PlanReasonCode;
  /** Plain-language reason. */
  reason: string;
  /** When the WhatsApp lookup behind this decision was made. */
  checked_at?: string;
  /** For the SMS fallback: minutes after WhatsApp is sent. */
  fallback_after_minutes?: number;
  /** WhatsApp skipped because its instance is disconnected: since when. */
  disconnected_since?: string;
  /** whatsapp_failed: the normalized delivery error WhatsApp failed with, e.g. whatsapp_template_required. */
  whatsapp_error?: string;
  /** Push: how many devices the person had registered when the message was accepted. */
  devices?: number;
}

export interface ExplainOptions {
  /** Date of the cached WhatsApp lookup behind `onWhatsapp`. */
  lookupCheckedAt?: Date | null;
  fallbackMinutes: number;
}

const CHANNEL_NAMES: Record<Channel, string> = { whatsapp: "WhatsApp", sms: "SMS", email: "email", push: "push" };

function day(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function minute(d: Date): string {
  return `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function lowerFirst(s: string): string {
  return s.charAt(0).toLowerCase() + s.slice(1);
}

/** Plain-language text for a skip reason. */
export function skipReasonText(
  channel: Channel,
  reason: SkipReason,
  opts: Pick<ExplainOptions, "lookupCheckedAt"> & { downSince?: Date | null } = {},
): string {
  const name = CHANNEL_NAMES[channel];
  switch (reason) {
    case "no_address":
      return channel === "email" ? "No email address given." : "No phone number given.";
    case "no_push_device":
      return "The person has no registered push device.";
    case "expired":
      return "Its ttl ran out before a push service took it.";
    case "no_contact":
      return "No contact has this person's Entra object id, so there is no phone number or email address.";
    case "channel_not_allowed":
      return `This API key may not send ${name}.`;
    case "no_template_variant":
      return `The template had no ${name} version.`;
    case "provider_not_configured":
      return `No ${name} provider is configured on this RelayBoss.`;
    case "opted_out":
      return `The recipient opted out of ${name}.`;
    case "not_on_whatsapp":
      return `The number is not on WhatsApp${opts.lookupCheckedAt ? ` (checked ${day(opts.lookupCheckedAt)})` : ""}.`;
    case "whatsapp_disconnected":
      return `WhatsApp skipped: the instance has been disconnected${opts.downSince ? ` since ${minute(opts.downSince)}` : ""}.`;
    case "no_content":
      return channel === "email" ? "Email needs content.subject." : `The content has no ${name} text.`;
    case "meta_template_required":
      return "whatsapp skipped: Meta requires an approved template for business-initiated messages, and RelayBoss relays the app's own content.";
  }
}

/**
 * The routing plan in words: one entry per channel considered (all three in auto mode, the requested ones
 * otherwise), saying whether it is sent, held back as the SMS fallback or skipped, and why.
 * Takes the same input as planDeliveries() and its result.
 */
export function explainPlan(input: PlanInput, plan: Plan, opts: ExplainOptions): PlanEntry[] {
  const checkedAt = opts.lookupCheckedAt && input.onWhatsapp !== null ? opts.lookupCheckedAt : null;
  const checked = checkedAt ? { checked_at: checkedAt.toISOString() } : {};
  const downSince = input.whatsappDownSince ?? null;
  const textOpts = { ...opts, lookupCheckedAt: checkedAt, downSince };
  const down = downSince ? { disconnected_since: downSince.toISOString() } : {};
  const byChannel = new Map(plan.deliveries.map((d) => [d.channel, d]));
  const skip = (channel: Channel, reason: SkipReason): PlanEntry => ({
    channel,
    decision: "skip",
    reason_code: reason,
    reason: skipReasonText(channel, reason, textOpts),
    ...(reason === "not_on_whatsapp" ? checked : {}),
    ...(reason === "whatsapp_disconnected" ? down : {}),
  });

  if (input.requested !== "auto") {
    return [...new Set(input.requested)].map((channel): PlanEntry => {
      const d = byChannel.get(channel);
      if (d?.status === "skipped") return skip(channel, d.reason ?? "no_content");
      return { channel, decision: "send", reason_code: "requested", reason: `${CHANNEL_NAMES[channel]} was requested in "channels".` };
    });
  }

  const wa = byChannel.get("whatsapp");
  const sms = byChannel.get("sms");
  const em = byChannel.get("email");

  let waEntry: PlanEntry;
  if (wa?.status === "pending") {
    waEntry =
      input.onWhatsapp === true
        ? {
            channel: "whatsapp",
            decision: "send",
            reason_code: "on_whatsapp",
            reason: `The number is on WhatsApp${checkedAt ? ` (checked ${day(checkedAt)})` : ""}.`,
            ...checked,
          }
        : {
            channel: "whatsapp",
            decision: "send",
            reason_code: "whatsapp_unchecked",
            reason: "WhatsApp is tried first; whether the number is on WhatsApp is checked just before sending.",
          };
  } else {
    waEntry = skip(
      "whatsapp",
      blockReason("whatsapp", input) ??
        (input.onWhatsapp === false ? "not_on_whatsapp" : downSince ? "whatsapp_disconnected" : "no_content"),
    );
  }

  let smsEntry: PlanEntry;
  if (wa?.status === "pending") {
    smsEntry = plan.smsFallback
      ? {
          channel: "sms",
          decision: "fallback",
          reason_code: "sms_fallback",
          reason: `Sent only if WhatsApp fails, or is not delivered within ${opts.fallbackMinutes} minutes of being sent.`,
          fallback_after_minutes: opts.fallbackMinutes,
        }
      : skip("sms", blockReason("sms", input) ?? "no_content");
  } else if (sms?.status === "pending") {
    smsEntry = {
      channel: "sms",
      decision: "send",
      reason_code: "sms_instead_of_whatsapp",
      reason:
        waEntry.reason_code === "whatsapp_disconnected"
          ? `Sent by SMS because the WhatsApp instance has been disconnected since ${minute(downSince!)}.`
          : `Sent by SMS because WhatsApp cannot be used: ${lowerFirst(waEntry.reason)}`,
      ...(waEntry.reason_code === "not_on_whatsapp" ? checked : {}),
      ...(waEntry.reason_code === "whatsapp_disconnected" ? down : {}),
    };
  } else {
    smsEntry = skip("sms", sms?.reason ?? blockReason("sms", input) ?? "no_content");
  }

  const emailEntry: PlanEntry =
    em?.status === "pending"
      ? { channel: "email", decision: "send", reason_code: "email_given", reason: "An email address was given." }
      : skip("email", em?.reason ?? blockReason("email", input) ?? "no_content");

  const entries = [waEntry, smsEntry, emailEntry];
  // Push is only considered for a person (to.user); messages to a bare phone number or address leave it out.
  const push = byChannel.get("push");
  if (push) {
    const n = input.pushDevices ?? 0;
    entries.push(
      push.status === "pending"
        ? {
            channel: "push",
            decision: "send",
            reason_code: "push_devices",
            reason: `The person has ${n} registered push device${n === 1 ? "" : "s"}.`,
            devices: n,
          }
        : skip("push", push.reason ?? "no_push_device"),
    );
  }
  return entries;
}

/** Should the SMS fallback fire for a WhatsApp delivery in this state? */
export function needsSmsFallback(whatsappStatus: DeliveryStatus): boolean {
  return whatsappStatus !== "delivered" && whatsappStatus !== "read";
}

/** Is a cached WhatsApp lookup still fresh? */
export function isLookupFresh(checkedAt: Date, now: Date, maxAgeDays: number): boolean {
  return now.getTime() - checkedAt.getTime() < maxAgeDays * 24 * 60 * 60 * 1000;
}
