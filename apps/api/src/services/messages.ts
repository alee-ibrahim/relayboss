import { DELIVERY_ERRORS, type DeliveryError } from "@relayboss/providers";
import {
  aggregateMessageStatus,
  checkSmsLength,
  explainPlan,
  isLookupFresh,
  nextDeliveryStatus,
  normalizeEmail,
  normalizePhone,
  planDeliveries,
  renderVariant,
  TemplateError,
  type Channel,
  type DeliveryStatus,
  type Lang,
  type RequestedChannels,
  type TemplateVariant,
  type TemplateVars,
} from "@relayboss/shared";
import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNull, or } from "drizzle-orm";
import { apps, deliveries, deliveryEvents, messages, optOuts, templates, templateVariants, whatsappContacts } from "../db/schema";
import type { Deps } from "../deps";
import { alertOperators } from "../lib/alerts";
import { sha256Hex } from "../lib/crypto";
import { ApiError } from "../lib/errors";
import { getAppAttachments } from "./attachments";
import { buildMessageView, type MessageView } from "./message-view";
import { listSenders, resolveSenders } from "./senders";
import { whatsappDownSince, whatsappInstanceFor } from "./whatsapp-connection";

export type AppRow = typeof apps.$inferSelect;
export type MessageRow = typeof messages.$inferSelect;
export type DeliveryRow = typeof deliveries.$inferSelect;
export type VariantRow = typeof templateVariants.$inferSelect;
export type EventRow = typeof deliveryEvents.$inferSelect;
export type { MessageView };

export const QUEUES = {
  deliver: "deliver",
  smsFallback: "sms-fallback",
  notifyApp: "notify-app",
  pollSms: "poll-sms",
  cleanup: "cleanup-attachments",
  redact: "redact-message-content",
  whatsappConnection: "whatsapp-connection",
} as const;

/** Status webhook event types. */
export const WEBHOOK_EVENTS = ["message.sent", "message.delivered", "message.read", "message.failed", "message.fallback"] as const;
export type WebhookEventType = (typeof WEBHOOK_EVENTS)[number];

export interface NotifyJob {
  eventId: string;
  type: WebhookEventType;
  messageId: string;
  deliveryId: string;
  at: string;
}

export interface SendInput {
  to: { phone?: string; email?: string };
  template: string;
  lang: Lang;
  vars: TemplateVars;
  channels: RequestedChannels;
  attachments: string[];
  idempotencyKey?: string;
  /** Pick one of the app's senders instead of the default. */
  from?: { email?: string; sms?: string };
}

export interface SendOptions {
  /** Channels the API key may send on. Null/undefined = all. */
  allowedChannels?: readonly Channel[] | null;
  /** Recorded on the message for the admin log. */
  apiKeyId?: string | null;
  adminTokenId?: string | null;
}

export function canUseTemplate(app: AppRow, key: string): boolean {
  if (app.allowedTemplates && app.allowedTemplates.length > 0) return app.allowedTemplates.includes(key);
  return key.startsWith(`${app.id}.`);
}

export function toVariant(v: VariantRow): TemplateVariant {
  return {
    channel: v.channel,
    lang: v.lang,
    subject: v.subject,
    body: v.body,
    html: v.html,
    metaTemplateName: v.metaTemplateName,
    metaLanguage: v.metaLanguage,
    metaParams: v.metaParams,
  };
}

async function loadTemplate(deps: Pick<Deps, "db">, key: string) {
  const [tpl] = await deps.db.select().from(templates).where(eq(templates.key, key));
  if (!tpl) return null;
  const variants = await deps.db.select().from(templateVariants).where(eq(templateVariants.templateId, tpl.id));
  return { tpl, variants };
}

export async function getVariant(deps: Pick<Deps, "db">, key: string, channel: Channel, lang: Lang) {
  const t = await loadTemplate(deps, key);
  return t?.variants.find((v) => v.channel === channel && v.lang === lang) ?? null;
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

async function isOptedOut(deps: Pick<Deps, "db">, phone: string | null, email: string | null) {
  const conds = [];
  if (phone) conds.push(and(eq(optOuts.kind, "phone"), eq(optOuts.value, phone)));
  if (email) conds.push(and(eq(optOuts.kind, "email"), eq(optOuts.value, email)));
  if (conds.length === 0) return { phone: false, email: false };
  const rows = await deps.db.select().from(optOuts).where(or(...conds));
  return { phone: rows.some((r) => r.kind === "phone"), email: rows.some((r) => r.kind === "email") };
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

  if (!canUseTemplate(app, input.template)) {
    throw new ApiError(403, "template_not_allowed", `App "${app.id}" may not use template "${input.template}".`);
  }
  const loaded = await loadTemplate(deps, input.template);
  if (!loaded) throw new ApiError(404, "unknown_template", `Template "${input.template}" does not exist.`);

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
    template: loaded.tpl,
    from: input.from,
    config,
  });

  const phone = input.to.phone
    ? normalizePhone(input.to.phone, { defaultCountryCode: config.DEFAULT_COUNTRY_CODE, localLength: config.LOCAL_NUMBER_LENGTH })
    : null;
  if (input.to.phone && !phone) {
    throw new ApiError(422, "invalid_phone", `"${input.to.phone}" is not a valid phone number.`, {
      errors: [{ field: "body.to.phone", code: "invalid_phone", message: "Not a valid phone number." }],
    });
  }
  const email = input.to.email ? normalizeEmail(input.to.email) : null;
  if (!phone && !email) throw new ApiError(422, "no_recipient", "Give to.phone, to.email or both.");

  const variants = loaded.variants.filter((v) => v.lang === input.lang);
  const optedOut = await isOptedOut(deps, phone, email);
  const lookup = phone ? await readCachedLookup(deps, phone) : { onWhatsapp: null, checkedAt: null };
  // Auto mode routes around a disconnected WhatsApp instance.
  const whatsappDown =
    phone && input.channels === "auto" ? await whatsappDownSince(deps, whatsappInstanceFor(deps, senders)) : null;
  const planInput = {
    requested: input.channels,
    phone,
    email,
    variants: new Set(variants.map((v) => v.channel)),
    optedOut,
    onWhatsapp: lookup.onWhatsapp,
    allowed,
    available: availableChannels(deps),
    whatsappDownSince: whatsappDown,
  };
  const plan = planDeliveries(planInput);
  const planEntries = explainPlan(planInput, plan, {
    lookupCheckedAt: lookup.checkedAt,
    fallbackMinutes: config.SMS_FALLBACK_MINUTES,
    template: input.template,
    lang: input.lang,
  });

  // Render now so bad variables fail the request instead of the job.
  const toRender = new Set<Channel>(plan.deliveries.filter((d) => d.status === "pending").map((d) => d.channel));
  if (plan.smsFallback) toRender.add("sms");
  for (const channel of toRender) {
    const v = variants.find((x) => x.channel === channel);
    if (!v) continue;
    try {
      const rendered = renderVariant(toVariant(v), input.vars);
      if (channel === "sms") {
        const { ok, info } = checkSmsLength(rendered.text, config.SMS_MAX_SEGMENTS);
        if (!ok) {
          throw new ApiError(
            422,
            "sms_too_long",
            `The SMS needs ${info.segments} parts; the limit is ${config.SMS_MAX_SEGMENTS}.`,
            { sms: { ...info, max_segments: config.SMS_MAX_SEGMENTS } },
          );
        }
      }
    } catch (err) {
      if (err instanceof TemplateError) {
        throw new ApiError(422, "missing_variables", `The ${channel} template needs: ${err.missing.join(", ")}.`, {
          missing: err.missing,
          errors: err.missing.map((name) => ({ field: `body.vars.${name}`, code: "required", message: "Required by the template." })),
        });
      }
      throw err;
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
        templateKey: input.template,
        lang: input.lang,
        toPhone: phone,
        toEmail: email,
        vars: input.vars,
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
    if (d.status === "pending") await queue.send(QUEUES.deliver, { deliveryId: d.id }, { singletonKey: d.id });
  }
  return { view: viewMessage(deps, { message: result.m, deliveries: result.ds, events: result.events }), created: true as const };
}

/** Recompute a message's status from its live (not superseded) deliveries. */
export async function refreshMessageStatus(deps: Pick<Deps, "db">, messageId: string) {
  const ds = await deps.db
    .select({ status: deliveries.status })
    .from(deliveries)
    .where(and(eq(deliveries.messageId, messageId), isNull(deliveries.supersededBy)));
  const status = aggregateMessageStatus(ds.map((d) => d.status));
  const [before] = await deps.db.select({ status: messages.status }).from(messages).where(eq(messages.id, messageId));
  if (before?.status !== status) {
    await deps.db.update(messages).set({ status, updatedAt: new Date() }).where(eq(messages.id, messageId));
  }
  return { status, changed: before?.status !== status };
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
  } = {},
) {
  const status = nextDeliveryStatus(delivery.status, incoming);
  const changed = status !== delivery.status;
  const now = new Date();
  const patch: Partial<DeliveryRow> = { updatedAt: now };
  if (changed) {
    patch.status = status;
    if ((status === "sent" || status === "delivered" || status === "read") && !delivery.sentAt) patch.sentAt = now;
    if ((status === "delivered" || status === "read") && !delivery.deliveredAt) patch.deliveredAt = now;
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
  if (!changed && !extra.providerMessageId && !extra.response && !extra.raw) return delivery;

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
