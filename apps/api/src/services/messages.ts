import { DELIVERY_ERRORS, type DeliveryError } from "@relayboss/providers";
import {
  aggregateMessageStatus,
  checkSmsLength,
  contentChannels,
  explainPlan,
  isLookupFresh,
  nextDeliveryStatus,
  normalizeEmail,
  normalizePhone,
  phoneText,
  resolveEmailLayout,
  planDeliveries,
  type Channel,
  type DeliveryStatus,
  type EmailLayoutOptions,
  type MessageContent,
  type PlanInput,
  type RequestedChannels,
  type WhatsAppMetaPayload,
} from "@relayboss/shared";
import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { apps, deliveries, deliveryEvents, messages, whatsappContacts } from "../db/schema";
import type { Deps } from "../deps";
import { alertOperators } from "../lib/alerts";
import { sha256Hex } from "../lib/crypto";
import { ApiError } from "../lib/errors";
import { sanitizeEmailHtml } from "../lib/sanitize";
import { getAppAttachments } from "./attachments";
import { normaliseEntraOid, recipientByEntraOid } from "./contacts";
import { countDevices } from "./push";
import { recipientOptOuts } from "./opt-outs";
import { costColumns, type CostRecord } from "./cost";
import { buildMessageView, type MessageView } from "./message-view";
import { listSenders, resolveSenders } from "./senders";
import { whatsappDownSince, whatsappInstanceFor } from "./whatsapp-connection";

export type AppRow = typeof apps.$inferSelect;
export type MessageRow = typeof messages.$inferSelect;
export type DeliveryRow = typeof deliveries.$inferSelect;
export type EventRow = typeof deliveryEvents.$inferSelect;
export type { MessageView };

export const QUEUES = {
  deliver: "deliver",
  pushUrgent: "push-urgent",
  smsFallback: "sms-fallback",
  notifyApp: "notify-app",
  pollSms: "poll-sms",
  cleanup: "cleanup-attachments",
  redact: "redact-message-content",
  whatsappConnection: "whatsapp-connection",
  emailEvents: "email-events",
} as const;

/** Status webhook event types. */
export const WEBHOOK_EVENTS = ["message.sent", "message.delivered", "message.read", "message.failed", "message.fallback"] as const;
export type WebhookEventType = (typeof WEBHOOK_EVENTS)[number];

/** An urgent push: the first send of a delivery, or repeat number `repeat` of it. */
export interface UrgentPushJob {
  deliveryId: string;
  repeat?: number;
}

export interface NotifyJob {
  eventId: string;
  type: WebhookEventType;
  messageId: string;
  deliveryId: string;
  at: string;
}

/** Inbox webhook event types, sent to the front app (the app with an inbox:proxy key). */
export const INBOX_EVENTS = ["inbox.created", "inbox.read"] as const;
export type InboxEventType = (typeof INBOX_EVENTS)[number];

/** An inbox event for one front app. The item is read when the webhook is sent; the unread count is fixed here. */
export interface InboxNotifyJob {
  eventId: string;
  type: InboxEventType;
  /** The front app that receives it. */
  appId: string;
  itemId: string;
  /** The notification (message) of the item. */
  messageId: string;
  user: string;
  unreadCount: number;
  at: string;
}

export interface SendInput {
  /**
   * Who gets it. `user` is an Entra object id: the person's contact gives the phone number and email address;
   * `phone`/`email` given alongside it take the place of the contact's own.
   */
  to: { phone?: string; email?: string; user?: string };
  /** What to send; `text` is the fallback for every channel. `email.layout`: the app's header/footer, or false. */
  content: MessageContent & { email?: { layout?: EmailLayoutOptions | false } };
  /** Provider-specific WhatsApp payloads, relayed as given: `meta` goes to the Meta Cloud API unchanged. */
  whatsapp?: { meta?: WhatsAppMetaPayload };
  channels: RequestedChannels;
  attachments: string[];
  idempotencyKey?: string;
  /** Pick one of the app's senders instead of the default. */
  from?: { email?: string; sms?: string };
  /**
   * Notification fields (POST /v1/notifications) that are not part of the message itself: only part of the request
   * hash, so an Idempotency-Key reused with another kind, group or flag is a 409.
   */
  notification?: Record<string, unknown>;
}

export interface SendOptions {
  /** Channels the API key may send on. Null/undefined = all. */
  allowedChannels?: readonly Channel[] | null;
  /** Recorded on the message for the admin log. */
  apiKeyId?: string | null;
  adminTokenId?: string | null;
  /** Leave the person's email address out (notifications never go by email). */
  skipEmail?: boolean;
  /**
   * Accept a person (to.user) with neither a contact nor a push device instead of 422 unknown_user: notifications
   * still create the inbox item, and every channel is skipped.
   */
  allowUnknownUser?: boolean;
  /** Runs in the transaction that creates the message (not on a replay), before any delivery is queued. */
  onCreate?: (tx: Parameters<Parameters<Deps["db"]["transaction"]>[0]>[0], message: MessageRow) => Promise<void>;
}

/** Content as stored: empty optional fields dropped, HTML sanitized. */
export function cleanContent(c: MessageContent): MessageContent {
  const out: MessageContent = { text: c.text };
  for (const k of ["subject", "markdown", "sms", "whatsapp"] as const) {
    const v = c[k];
    if (typeof v === "string" && v.trim()) out[k] = v;
  }
  if (c.whatsapp_meta?.template) out.whatsapp_meta = c.whatsapp_meta;
  if (c.push) {
    const push: NonNullable<MessageContent["push"]> = {};
    for (const k of ["title", "text", "link", "tag"] as const) {
      const v = c.push[k];
      if (typeof v === "string" && v.trim()) push[k] = v.trim();
    }
    if (c.push.urgency) push.urgency = c.push.urgency;
    if (typeof c.push.ttl === "number") push.ttl = c.push.ttl;
    if (c.push.repeat) push.repeat = { every: c.push.repeat.every, times: c.push.repeat.times };
    if (Object.keys(push).length) out.push = push;
  }
  if (c.email_layout === false || (c.email_layout && Object.keys(c.email_layout).length)) out.email_layout = c.email_layout;
  if (c.html?.trim()) {
    const html = sanitizeEmailHtml(c.html);
    if (html.trim()) out.html = html;
  }
  return out;
}

/** 422 invalid_content when email would be sent (asked for, or an address given in auto mode) without a subject. */
export function checkContent(
  content: MessageContent,
  plan: ReadonlyArray<{ channel: Channel; status: string; reason?: string }>,
  opts: { auto: boolean; email: boolean },
): void {
  const emailWanted = plan.some((d) => d.channel === "email" && d.reason === "no_content") || (opts.auto && opts.email);
  if (emailWanted && !contentChannels(content).has("email")) {
    throw new ApiError(422, "invalid_content", "Email needs a subject: give content.subject, or leave to.email out.", {
      errors: [{ field: "body.content.subject", code: "required", message: "Required to send email." }],
    });
  }
}

async function readCachedLookup(deps: Pick<Deps, "db" | "config">, phone: string): Promise<{ onWhatsapp: boolean | null; checkedAt: Date | null }> {
  const [row] = await deps.db.select().from(whatsappContacts).where(eq(whatsappContacts.phone, phone));
  if (!row || !isLookupFresh(row.checkedAt, new Date(), deps.config.WHATSAPP_LOOKUP_TTL_DAYS)) return { onWhatsapp: null, checkedAt: null };
  return { onWhatsapp: row.onWhatsapp, checkedAt: row.checkedAt };
}

export async function cacheLookup(deps: Pick<Deps, "db">, phone: string, onWhatsapp: boolean, provider: string) {
  await deps.db
    .insert(whatsappContacts)
    .values({ phone, onWhatsapp, provider, checkedAt: new Date() })
    .onConflictDoUpdate({ target: whatsappContacts.phone, set: { onWhatsapp, provider, checkedAt: new Date() } });
}

/** JSON with object keys sorted, so equal requests hash equally whatever the key order. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** Fingerprint of a send request (everything but the Idempotency-Key). */
export function requestHash(input: SendInput): string {
  const { idempotencyKey: _ignored, ...rest } = input;
  return sha256Hex(canonicalJson(rest));
}

/** Channels with a configured provider. */
export function availableChannels(deps: Pick<Deps, "providers">): Set<Channel> {
  const out = new Set<Channel>();
  if (deps.providers.whatsapp) out.add("whatsapp");
  if (deps.providers.sms) out.add("sms");
  if (deps.providers.email) out.add("email");
  if (deps.providers.push) out.add("push");
  return out;
}

export function viewMessage(deps: Pick<Deps, "config">, full: { message: MessageRow; deliveries: DeliveryRow[]; events: EventRow[] }) {
  return buildMessageView(full.message, full.deliveries, full.events, deps.config);
}

export async function getMessage(deps: Pick<Deps, "db">, id: string, appId?: string) {
  const where = appId ? and(eq(messages.id, id), eq(messages.appId, appId)) : eq(messages.id, id);
  const [m] = await deps.db.select().from(messages).where(where);
  if (!m) return null;
  const ds = await deps.db.select().from(deliveries).where(eq(deliveries.messageId, id)).orderBy(asc(deliveries.createdAt));
  const events = ds.length
    ? await deps.db
        .select()
        .from(deliveryEvents)
        .where(inArray(deliveryEvents.deliveryId, ds.map((d) => d.id)))
        .orderBy(asc(deliveryEvents.at), asc(deliveryEvents.id))
    : [];
  return { message: m, deliveries: ds, events };
}

async function replay(deps: Pick<Deps, "db" | "config">, existing: MessageRow, hash: string) {
  if (existing.requestHash && existing.requestHash !== hash) {
    throw new ApiError(
      409,
      "idempotency_conflict",
      `Idempotency-Key "${existing.idempotencyKey}" was already used for message ${existing.id} with a different request body.`,
      { message_id: existing.id },
    );
  }
  const full = await getMessage(deps, existing.id);
  return { view: viewMessage(deps, full!), created: false as const };
}

/**
 * Validate, plan and queue a message. A repeat with the same Idempotency-Key and body returns the original
 * message (`created: false`); the same key with another body is a 409 idempotency_conflict.
 */
export async function createMessage(deps: Deps, app: AppRow, input: SendInput, options: SendOptions = {}) {
  const { db, config, queue } = deps;
  const hash = requestHash(input);

  if (input.idempotencyKey) {
    const [existing] = await db
      .select()
      .from(messages)
      .where(and(eq(messages.appId, app.id), eq(messages.idempotencyKey, input.idempotencyKey)));
    if (existing) return replay(deps, existing, hash);
  }

  const { email: emailOptions, ...given } = input.content;
  const content = cleanContent({
    ...given,
    whatsapp_meta: input.whatsapp?.meta ?? null,
    // The app's default layout (set by an admin) under the message's own; fixed now, so a later change to the app
    // does not alter queued or retried messages.
    email_layout: resolveEmailLayout(app.emailLayout, emailOptions?.layout) ?? null,
  });

  const allowed = options.allowedChannels?.length ? new Set<Channel>(options.allowedChannels) : null;
  if (allowed && input.channels !== "auto") {
    const denied = input.channels.filter((ch) => !allowed.has(ch));
    if (denied.length) {
      throw new ApiError(403, "channel_not_allowed", `This API key may not send on ${denied.join(", ")}.`, { channels: denied });
    }
  }
  const senders = resolveSenders({
    app,
    senders: await listSenders(deps, app.id),
    from: input.from,
    config,
  });

  // A person (to.user): their contact's phone and email, and their push devices. Someone with push devices but no
  // contact yet can still be sent to (push only); with allowUnknownUser, so can someone with neither.
  const userOid = input.to.user ? (normaliseEntraOid(input.to.user, "to.user") ?? null) : null;
  const pushDevices = userOid ? await countDevices(deps, userOid) : 0;
  const person = userOid
    ? await recipientByEntraOid(deps, userOid, { optional: pushDevices > 0 || Boolean(options.allowUnknownUser) })
    : null;
  const givenPhone = input.to.phone
    ? normalizePhone(input.to.phone, { defaultCountryCode: config.DEFAULT_COUNTRY_CODE, localLength: config.LOCAL_NUMBER_LENGTH })
    : null;
  if (input.to.phone && !givenPhone) {
    throw new ApiError(422, "invalid_phone", `"${input.to.phone}" is not a valid phone number.`, {
      errors: [{ field: "body.to.phone", code: "invalid_phone", message: "Not a valid phone number." }],
    });
  }
  const phone = givenPhone ?? person?.phone ?? null;
  const givenOrContactEmail = (input.to.email ? normalizeEmail(input.to.email) : null) ?? person?.email ?? null;
  if (!phone && !givenOrContactEmail && !(userOid && (pushDevices > 0 || options.allowUnknownUser))) throw new ApiError(422, "no_recipient", "Give to.phone, to.email or to.user.");
  const email = options.skipEmail ? null : givenOrContactEmail;

  const optedOut = await recipientOptOuts(deps, app, phone, email);
  const lookup = phone ? await readCachedLookup(deps, phone) : { onWhatsapp: null, checkedAt: null };
  // Auto mode routes around a disconnected WhatsApp instance.
  const whatsappDown =
    phone && input.channels === "auto" ? await whatsappDownSince(deps, whatsappInstanceFor(deps, senders)) : null;
  const planInput: PlanInput = {
    requested: input.channels,
    phone,
    email,
    withContent: contentChannels(content),
    optedOut,
    onWhatsapp: lookup.onWhatsapp,
    allowed,
    available: availableChannels(deps),
    whatsappDownSince: whatsappDown,
    user: userOid,
    pushDevices,
    noContact: Boolean(person && !person.found),
    // Approvals want WhatsApp: without a phone the plan says why it was skipped.
    requirePhone: input.notification?.approval === true,
  };
  const plan = planDeliveries(planInput);
  const planEntries = explainPlan(planInput, plan, { lookupCheckedAt: lookup.checkedAt, fallbackMinutes: config.SMS_FALLBACK_MINUTES });
  checkContent(content, plan.deliveries, { auto: input.channels === "auto", email: Boolean(email) });

  // Check the SMS length now so the request fails instead of the job.
  if (plan.smsFallback || plan.deliveries.some((d) => d.channel === "sms" && d.status === "pending")) {
    const { ok, info } = checkSmsLength(phoneText(content, "sms"), config.SMS_MAX_SEGMENTS);
    if (!ok) {
      throw new ApiError(422, "sms_too_long", `The SMS needs ${info.segments} parts; the limit is ${config.SMS_MAX_SEGMENTS}.`, {
        sms: { ...info, max_segments: config.SMS_MAX_SEGMENTS },
        errors: [{ field: "body.content.sms", code: "too_long", message: `Needs ${info.segments} SMS parts; the limit is ${config.SMS_MAX_SEGMENTS}.` }],
      });
    }
  }

  const atts = await getAppAttachments(deps, app.id, input.attachments);
  const pending = plan.deliveries.filter((d) => d.status === "pending");

  const result = await db.transaction(async (tx) => {
    const inserted = await tx
      .insert(messages)
      .values({
        appId: app.id,
        idempotencyKey: input.idempotencyKey ?? null,
        requestHash: hash,
        plan: planEntries,
        content,
        toPhone: phone,
        toEmail: email,
        toUser: userOid,
        requestedChannels: input.channels,
        smsFallback: plan.smsFallback,
        senders,
        attachments: atts.map((a) => ({ id: a.id, filename: a.filename, sha256: a.sha256, size: a.size, contentType: a.contentType })),
        status: pending.length ? "queued" : "failed",
        apiKeyId: options.apiKeyId ?? null,
        adminTokenId: options.adminTokenId ?? null,
      })
      .onConflictDoNothing()
      .returning();
    const m = inserted[0];
    if (!m) return null; // lost an idempotency race
    if (options.onCreate) await options.onCreate(tx, m);
    const ds = plan.deliveries.length
      ? await tx
          .insert(deliveries)
          .values(plan.deliveries.map((d) => ({ messageId: m.id, channel: d.channel, status: d.status, reason: d.reason ?? null })))
          .returning()
      : [];
    const events = ds.length
      ? await tx
          .insert(deliveryEvents)
          .values(ds.map((d) => ({ deliveryId: d.id, status: d.status, detail: d.reason ? { reason: d.reason } : null })))
          .returning()
      : [];
    return { m, ds, events };
  });

  if (!result) {
    const [existing] = await db
      .select()
      .from(messages)
      .where(and(eq(messages.appId, app.id), eq(messages.idempotencyKey, input.idempotencyKey ?? "")));
    return replay(deps, existing!, hash);
  }

  for (const d of result.ds) {
    if (d.status !== "pending") continue;
    const urgent = d.channel === "push" && content.push?.urgency === "high";
    await queue.send(urgent ? QUEUES.pushUrgent : QUEUES.deliver, { deliveryId: d.id }, { singletonKey: d.id });
  }
  return { view: viewMessage(deps, { message: result.m, deliveries: result.ds, events: result.events }), created: true as const };
}

/**
 * Recompute a message's status from its live (not superseded) deliveries. Runs after every delivery update; the
 * message row is locked while it reads the deliveries, so two updates landing together cannot leave a stale status.
 */
export async function refreshMessageStatus(deps: Pick<Deps, "db">, messageId: string) {
  return deps.db.transaction(async (tx) => {
    const [before] = await tx.select({ status: messages.status }).from(messages).where(eq(messages.id, messageId)).for("update");
    const ds = await tx
      .select({ status: deliveries.status })
      .from(deliveries)
      .where(and(eq(deliveries.messageId, messageId), isNull(deliveries.supersededBy)));
    const status = aggregateMessageStatus(ds.map((d) => d.status));
    if (before && before.status !== status) {
      await tx.update(messages).set({ status, updatedAt: new Date() }).where(eq(messages.id, messageId));
    }
    return { status, changed: Boolean(before) && before?.status !== status };
  });
}

const EVENT_FOR: Partial<Record<DeliveryStatus, WebhookEventType>> = {
  sent: "message.sent",
  delivered: "message.delivered",
  read: "message.read",
  failed: "message.failed",
};

/** Queue a status webhook to the app. The event id is fixed here so retries carry the same id. */
export async function queueWebhook(deps: Pick<Deps, "queue">, type: WebhookEventType, messageId: string, deliveryId: string) {
  const job: NotifyJob = { eventId: `evt_${randomUUID()}`, type, messageId, deliveryId, at: new Date().toISOString() };
  await deps.queue.send(QUEUES.notifyApp, job, { singletonKey: `${deliveryId}:${type}` });
}

/**
 * Apply a status to a delivery (from a send, a webhook or a poll), record it in
 * the audit trail, roll up the message status and notify the app. A failed
 * WhatsApp delivery in auto mode triggers the SMS fallback straight away.
 */
export async function applyDeliveryStatus(
  deps: Deps,
  delivery: DeliveryRow,
  incoming: DeliveryStatus,
  extra: {
    provider?: string;
    providerMessageId?: string;
    /** Normalized failure (when incoming is "failed"). */
    error?: DeliveryError;
    detail?: Record<string, unknown>;
    /** Raw provider result of a send attempt, kept for the admin message view. */
    response?: Record<string, unknown>;
    /** The provider's own status value(s) from a webhook or poll. */
    raw?: Record<string, unknown>;
    /** Cost to record (at send, or from a provider billing report). */
    cost?: CostRecord;
    /** When the provider says it happened (delivery events); default now. Used for sent_at/delivered_at. */
    at?: Date;
  } = {},
) {
  const status = nextDeliveryStatus(delivery.status, incoming);
  const changed = status !== delivery.status;
  const now = new Date();
  const at = extra.at && !Number.isNaN(extra.at.getTime()) && extra.at <= now ? extra.at : now;
  const patch: Partial<DeliveryRow> = { updatedAt: now };
  if (changed) {
    patch.status = status;
    if ((status === "sent" || status === "delivered" || status === "read") && !delivery.sentAt) patch.sentAt = at;
    if ((status === "delivered" || status === "read") && !delivery.deliveredAt) patch.deliveredAt = at;
  }
  if (extra.provider) patch.provider = extra.provider;
  if (extra.providerMessageId) patch.providerMessageId = extra.providerMessageId;
  if (extra.error && status === "failed") {
    patch.error = extra.error.reason.slice(0, 1000);
    patch.errorCode = extra.error.code;
  }
  if (extra.response || extra.raw || (extra.error && status === "failed")) {
    patch.providerResponse = {
      ...(extra.response ?? delivery.providerResponse),
      ...(extra.raw ? { last_status: extra.raw } : {}),
      ...(extra.error && status === "failed" ? { error: extra.error } : {}),
    };
  }
  if (extra.cost) Object.assign(patch, costColumns(extra.cost));
  if (!changed && !extra.providerMessageId && !extra.response && !extra.raw && !extra.cost) {
    // Nothing new for the delivery, but keep the message status in step (heals rows written by older versions).
    await refreshMessageStatus(deps, delivery.messageId);
    return delivery;
  }

  const [updated] = await deps.db.update(deliveries).set(patch).where(eq(deliveries.id, delivery.id)).returning();
  if (changed) {
    await deps.db.insert(deliveryEvents).values({
      deliveryId: delivery.id,
      status,
      detail: {
        ...extra.detail,
        ...(extra.error ? { error: extra.error } : {}),
        ...(extra.raw ? { provider_status: extra.raw } : {}),
      },
    });
  }
  const d = updated ?? delivery;
  if (changed && status === "failed" && extra.error && DELIVERY_ERRORS[extra.error.code]?.alert) {
    await alertOperators(deps.config, { provider: extra.provider ?? d.provider ?? "unknown", channel: d.channel, error: extra.error });
  }
  if (changed && d.channel === "whatsapp" && status === "failed") await triggerSmsFallback(deps, d);
  await refreshMessageStatus(deps, d.messageId);
  const event = changed ? EVENT_FOR[status] : undefined;
  if (event) await queueWebhook(deps, event, d.messageId, d.id);
  return d;
}

/** Hand a WhatsApp delivery over to SMS once (auto mode only). */
export async function triggerSmsFallback(deps: Deps, wa: DeliveryRow) {
  const [m] = await deps.db.select().from(messages).where(eq(messages.id, wa.messageId));
  if (!m?.smsFallback || !m.toPhone) return null;
  const sms = await deps.db.transaction(async (tx) => {
    const [fresh] = await tx.select().from(deliveries).where(eq(deliveries.id, wa.id)).for("update");
    if (!fresh || fresh.supersededBy || fresh.status === "delivered" || fresh.status === "read") return null;
    const [row] = await tx.insert(deliveries).values({ messageId: m.id, channel: "sms", status: "pending" }).returning();
    await tx.update(deliveries).set({ supersededBy: row!.id, updatedAt: new Date() }).where(eq(deliveries.id, wa.id));
    await tx.insert(deliveryEvents).values([
      { deliveryId: wa.id, status: fresh.status, detail: { fallback: "sms", sms_delivery: row!.id } },
      { deliveryId: row!.id, status: "pending", detail: { fallback_for: wa.id } },
    ]);
    return row!;
  });
  if (sms) {
    await deps.queue.send(QUEUES.deliver, { deliveryId: sms.id }, { singletonKey: sms.id });
    await refreshMessageStatus(deps, m.id);
    await queueWebhook(deps, "message.fallback", m.id, sms.id);
  }
  return sms;
}

/** Find a delivery by the provider's message id (webhooks, polling). */
export async function findDeliveryByProviderId(deps: Pick<Deps, "db">, provider: string, providerMessageId: string) {
  const [d] = await deps.db
    .select()
    .from(deliveries)
    .where(and(eq(deliveries.provider, provider), eq(deliveries.providerMessageId, providerMessageId)));
  return d ?? null;
}
