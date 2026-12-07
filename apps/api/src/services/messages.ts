import {
  aggregateMessageStatus,
  checkSmsLength,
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
import { and, asc, eq, isNull, or } from "drizzle-orm";
import { apps, deliveries, deliveryEvents, messages, optOuts, templates, templateVariants, whatsappContacts } from "../db/schema";
import type { Deps } from "../deps";
import { ApiError } from "../lib/errors";
import { getAppAttachments } from "./attachments";
import { listSenders, resolveSenders } from "./senders";

export type AppRow = typeof apps.$inferSelect;
export type MessageRow = typeof messages.$inferSelect;
export type DeliveryRow = typeof deliveries.$inferSelect;
export type VariantRow = typeof templateVariants.$inferSelect;

export const QUEUES = {
  deliver: "deliver",
  smsFallback: "sms-fallback",
  notifyApp: "notify-app",
  pollSms: "poll-sms",
  cleanup: "cleanup-attachments",
  redact: "redact-message-content",
} as const;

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

async function readCachedLookup(deps: Pick<Deps, "db" | "config">, phone: string): Promise<boolean | null> {
  const [row] = await deps.db.select().from(whatsappContacts).where(eq(whatsappContacts.phone, phone));
  if (!row) return null;
  return isLookupFresh(row.checkedAt, new Date(), deps.config.WHATSAPP_LOOKUP_TTL_DAYS) ? row.onWhatsapp : null;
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

export interface MessageView {
  id: string;
  app: string;
  template: string;
  lang: Lang;
  status: MessageRow["status"];
  created_at: string;
  updated_at: string;
  deliveries: Array<{
    id: string;
    channel: Channel;
    status: DeliveryStatus;
    provider: string | null;
    provider_message_id: string | null;
    reason: string | null;
    error: string | null;
    fallback_for: string | null;
    updated_at: string;
  }>;
}

export function messageView(m: MessageRow, ds: DeliveryRow[]): MessageView {
  const fallbackFor = new Map(ds.filter((d) => d.supersededBy).map((d) => [d.supersededBy!, d.id]));
  return {
    id: m.id,
    app: m.appId,
    template: m.templateKey,
    lang: m.lang,
    status: m.status,
    created_at: m.createdAt.toISOString(),
    updated_at: m.updatedAt.toISOString(),
    deliveries: ds.map((d) => ({
      id: d.id,
      channel: d.channel,
      status: d.status,
      provider: d.provider,
      provider_message_id: d.providerMessageId,
      reason: d.reason,
      error: d.error,
      fallback_for: fallbackFor.get(d.id) ?? null,
      updated_at: d.updatedAt.toISOString(),
    })),
  };
}

export async function getMessage(deps: Pick<Deps, "db">, id: string, appId?: string) {
  const where = appId ? and(eq(messages.id, id), eq(messages.appId, appId)) : eq(messages.id, id);
  const [m] = await deps.db.select().from(messages).where(where);
  if (!m) return null;
  const ds = await deps.db.select().from(deliveries).where(eq(deliveries.messageId, id)).orderBy(asc(deliveries.createdAt));
  return { message: m, deliveries: ds };
}

/** Validate, plan and queue a message. Replays return the original message (`created: false`). */
export async function createMessage(deps: Deps, app: AppRow, input: SendInput, options: SendOptions = {}) {
  const { db, config, queue } = deps;

  if (input.idempotencyKey) {
    const [existing] = await db
      .select()
      .from(messages)
      .where(and(eq(messages.appId, app.id), eq(messages.idempotencyKey, input.idempotencyKey)));
    if (existing) {
      const full = await getMessage(deps, existing.id);
      return { view: messageView(full!.message, full!.deliveries), created: false };
    }
  }

  if (!canUseTemplate(app, input.template)) {
    throw new ApiError(403, "template_not_allowed", `app ${app.id} may not use template ${input.template}`);
  }
  const loaded = await loadTemplate(deps, input.template);
  if (!loaded) throw new ApiError(404, "unknown_template", `template ${input.template} does not exist`);

  const allowed = options.allowedChannels?.length ? new Set<Channel>(options.allowedChannels) : null;
  if (allowed && input.channels !== "auto") {
    const denied = input.channels.filter((ch) => !allowed.has(ch));
    if (denied.length) throw new ApiError(403, "channel_not_allowed", `this API key may not send on ${denied.join(", ")}`);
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
  if (input.to.phone && !phone) throw new ApiError(422, "invalid_phone", "to.phone is not a valid phone number");
  const email = input.to.email ? normalizeEmail(input.to.email) : null;
  if (!phone && !email) throw new ApiError(422, "no_recipient", "give to.phone and/or to.email");

  // A key limited to some channels routes "auto" as if the other channels had no template variant.
  const variants = loaded.variants.filter((v) => v.lang === input.lang && (!allowed || allowed.has(v.channel)));
  const variantSet = new Set(variants.map((v) => v.channel));
  const optedOut = await isOptedOut(deps, phone, email);
  const onWhatsapp = phone ? await readCachedLookup(deps, phone) : null;
  const plan = planDeliveries({ requested: input.channels, phone, email, variants: variantSet, optedOut, onWhatsapp });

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
          throw new ApiError(422, "sms_too_long", `SMS needs ${info.segments} segments (max ${config.SMS_MAX_SEGMENTS})`, info);
        }
      }
    } catch (err) {
      if (err instanceof TemplateError) {
        throw new ApiError(422, "missing_variables", err.message, { missing: err.missing });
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
    if (ds.length) {
      await tx
        .insert(deliveryEvents)
        .values(ds.map((d) => ({ deliveryId: d.id, status: d.status, detail: d.reason ? { reason: d.reason } : null })));
    }
    return { m, ds };
  });

  if (!result) {
    const [existing] = await db
      .select()
      .from(messages)
      .where(and(eq(messages.appId, app.id), eq(messages.idempotencyKey, input.idempotencyKey ?? "")));
    const full = await getMessage(deps, existing!.id);
    return { view: messageView(full!.message, full!.deliveries), created: false };
  }

  for (const d of result.ds) {
    if (d.status === "pending") await queue.send(QUEUES.deliver, { deliveryId: d.id }, { singletonKey: d.id });
  }
  return { view: messageView(result.m, result.ds), created: true };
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
    error?: string;
    detail?: Record<string, unknown>;
    /** Raw provider result of a send attempt, kept for the admin message view. */
    response?: Record<string, unknown>;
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
  if (extra.error && status === "failed") patch.error = extra.error.slice(0, 1000);
  if (extra.response) patch.providerResponse = extra.response;
  if (!changed && !extra.providerMessageId && !extra.response) return delivery;

  const [updated] = await deps.db.update(deliveries).set(patch).where(eq(deliveries.id, delivery.id)).returning();
  if (changed) {
    await deps.db.insert(deliveryEvents).values({
      deliveryId: delivery.id,
      status,
      detail: { ...extra.detail, ...(extra.error ? { error: extra.error } : {}) },
    });
  }
  const d = updated ?? delivery;
  if (changed && d.channel === "whatsapp" && status === "failed") await triggerSmsFallback(deps, d);
  const roll = await refreshMessageStatus(deps, d.messageId);
  if (changed && (roll.changed || status === "read")) {
    await deps.queue.send(QUEUES.notifyApp, { messageId: d.messageId, deliveryId: d.id, status });
  }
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
