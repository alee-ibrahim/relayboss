import {
  extractVariables,
  normalizeEmail,
  normalizePhone,
  smsInfo,
  type Channel,
  type Lang,
  type MessageStatus,
} from "@relayboss/shared";
import { and, asc, desc, eq, ilike, inArray, lt, or, type SQL } from "drizzle-orm";
import { apiKeys, apps, deliveryEvents, messages, optOuts, templates, templateVariants } from "../db/schema";
import type { Deps } from "../deps";
import { ApiError } from "../lib/errors";
import { getMessage, listDeliveriesFor, messageView, toVariant } from "./messages";
import { emailAddressOf, listSenders, senderView } from "./senders";

/** Logic shared by the admin API and the MCP endpoint. */

export interface MessageSearch {
  app?: string;
  status?: MessageStatus;
  q?: string;
  before?: string;
  limit: number;
}

export async function searchMessages(deps: Pick<Deps, "db">, q: MessageSearch) {
  const conds: SQL[] = [];
  if (q.app) conds.push(eq(messages.appId, q.app));
  if (q.status) conds.push(eq(messages.status, q.status));
  if (q.before) conds.push(lt(messages.createdAt, new Date(q.before)));
  if (q.q) {
    const like = `%${q.q.replace(/[%_\\]/g, "\\$&")}%`;
    conds.push(
      or(ilike(messages.templateKey, like), ilike(messages.toPhone, like), ilike(messages.toEmail, like), eq(messages.idempotencyKey, q.q))!,
    );
  }
  const rows = await deps.db
    .select()
    .from(messages)
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(messages.createdAt))
    .limit(q.limit);
  const ds = await listDeliveriesFor(deps, rows.map((r) => r.id));
  return rows.map((m) => ({
    ...messageView(m, ds.filter((d) => d.messageId === m.id)),
    to_phone: m.toPhone,
    to_email: m.toEmail,
  }));
}

export async function getMessageDetail(deps: Pick<Deps, "db">, id: string) {
  const full = await getMessage(deps, id);
  if (!full) return null;
  const ids = full.deliveries.map((d) => d.id);
  const events = ids.length
    ? await deps.db.select().from(deliveryEvents).where(inArray(deliveryEvents.deliveryId, ids)).orderBy(asc(deliveryEvents.at))
    : [];
  return {
    ...messageView(full.message, full.deliveries),
    to_phone: full.message.toPhone,
    to_email: full.message.toEmail,
    vars: full.message.vars,
    channels: full.message.requestedChannels,
    senders: full.message.senders,
    attachments: full.message.attachments,
    events: events.map((e) => ({ delivery_id: e.deliveryId, status: e.status, detail: e.detail, at: e.at.toISOString() })),
  };
}

export async function listTemplates(deps: Pick<Deps, "db">, filter: { app?: string; ids?: string[] } = {}) {
  const conds: SQL[] = [];
  if (filter.app) conds.push(eq(templates.appId, filter.app));
  if (filter.ids) conds.push(inArray(templates.id, filter.ids.length ? filter.ids : ["00000000-0000-0000-0000-000000000000"]));
  const ts = await deps.db
    .select()
    .from(templates)
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(asc(templates.key));
  const vs = ts.length
    ? await deps.db.select().from(templateVariants).where(inArray(templateVariants.templateId, ts.map((t) => t.id)))
    : [];
  return ts.map((t) => ({
    id: t.id,
    key: t.key,
    appId: t.appId,
    description: t.description,
    emailSender: t.emailSender,
    smsSender: t.smsSender,
    updatedAt: t.updatedAt.toISOString(),
    variants: vs
      .filter((v) => v.templateId === t.id)
      .map((v) => ({
        ...toVariant(v),
        id: v.id,
        variables: extractVariables(`${v.subject ?? ""} ${v.body} ${v.html ?? ""}`),
        sms: v.channel === "sms" ? smsInfo(v.body) : null,
      })),
  }));
}

/** Find a template by id or key. */
export async function findTemplate(deps: Pick<Deps, "db">, idOrKey: string) {
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrKey);
  const [t] = await deps.db
    .select()
    .from(templates)
    .where(isUuid ? eq(templates.id, idOrKey) : eq(templates.key, idOrKey));
  if (!t) return null;
  return (await listTemplates(deps, { ids: [t.id] }))[0] ?? null;
}

export interface VariantInput {
  channel: Channel;
  lang: Lang;
  subject?: string | null;
  body: string;
  html?: string | null;
  metaTemplateName?: string | null;
  metaLanguage?: string | null;
  metaParams?: string[] | null;
}

export async function upsertVariant(deps: Pick<Deps, "db">, templateId: string, v: VariantInput) {
  const [tpl] = await deps.db.select({ id: templates.id }).from(templates).where(eq(templates.id, templateId));
  if (!tpl) throw new ApiError(404, "not_found", "template not found");
  const values = {
    templateId,
    channel: v.channel,
    lang: v.lang,
    subject: v.subject ?? null,
    body: v.body,
    html: v.html ?? null,
    metaTemplateName: v.metaTemplateName ?? null,
    metaLanguage: v.metaLanguage ?? null,
    metaParams: v.metaParams ?? null,
    updatedAt: new Date(),
  };
  const [row] = await deps.db
    .insert(templateVariants)
    .values(values)
    .onConflictDoUpdate({ target: [templateVariants.templateId, templateVariants.channel, templateVariants.lang], set: values })
    .returning();
  await deps.db.update(templates).set({ updatedAt: new Date() }).where(eq(templates.id, templateId));
  return { id: row!.id, sms: v.channel === "sms" ? smsInfo(v.body) : null };
}

export interface TemplatePatch {
  description?: string;
  emailSender?: string | null;
  smsSender?: string | null;
}

/** Update a template's description and pinned senders. A pinned sender must be one of the owning app's senders. */
export async function updateTemplate(deps: Pick<Deps, "db">, templateId: string, patch: TemplatePatch) {
  const [tpl] = await deps.db.select().from(templates).where(eq(templates.id, templateId));
  if (!tpl) throw new ApiError(404, "not_found", "template not found");
  const set: Partial<typeof templates.$inferInsert> = { updatedAt: new Date() };
  if (patch.description !== undefined) set.description = patch.description;
  if (patch.emailSender !== undefined || patch.smsSender !== undefined) {
    const senders = await listSenders(deps, tpl.appId);
    if (patch.emailSender !== undefined) {
      const address = patch.emailSender ? emailAddressOf(patch.emailSender) : null;
      if (patch.emailSender && !senders.some((s) => s.channel === "email" && s.value === address)) {
        throw new ApiError(422, "unknown_sender", `${patch.emailSender} is not an email sender of app ${tpl.appId}`);
      }
      set.emailSender = address;
    }
    if (patch.smsSender !== undefined) {
      if (patch.smsSender && !senders.some((s) => s.channel === "sms" && s.value === patch.smsSender)) {
        throw new ApiError(422, "unknown_sender", `${patch.smsSender} is not an SMS sender of app ${tpl.appId}`);
      }
      set.smsSender = patch.smsSender || null;
    }
  }
  await deps.db.update(templates).set(set).where(eq(templates.id, templateId));
  return { id: templateId };
}

export async function listAppsWithSenders(deps: Pick<Deps, "db">) {
  const as = await deps.db.select().from(apps).orderBy(asc(apps.id));
  const ks = await deps.db.select().from(apiKeys).orderBy(desc(apiKeys.createdAt));
  const ss = await listSenders(deps);
  return as.map((a) => ({
    id: a.id,
    name: a.name,
    statusWebhookUrl: a.statusWebhookUrl,
    rateLimitPerMinute: a.rateLimitPerMinute,
    allowedTemplates: a.allowedTemplates,
    whatsappSender: a.whatsappSender,
    disabled: a.disabled,
    senders: ss.filter((s) => s.appId === a.id).map(senderView),
    keys: ks
      .filter((k) => k.appId === a.id)
      .map((k) => ({
        id: k.id,
        name: k.name,
        prefix: k.prefix,
        scopes: k.scopes,
        allowedChannels: k.allowedChannels,
        createdAt: k.createdAt.toISOString(),
        lastUsedAt: k.lastUsedAt?.toISOString() ?? null,
        revokedAt: k.revokedAt?.toISOString() ?? null,
      })),
  }));
}

export function normaliseOptOut(deps: Pick<Deps, "config">, kind: "phone" | "email", value: string): string {
  const normalized =
    kind === "email"
      ? normalizeEmail(value)
      : normalizePhone(value, { defaultCountryCode: deps.config.DEFAULT_COUNTRY_CODE, localLength: deps.config.LOCAL_NUMBER_LENGTH });
  if (!normalized) throw new ApiError(422, "invalid_value", "not a valid phone number");
  return normalized;
}

export async function addOptOut(deps: Pick<Deps, "db" | "config">, kind: "phone" | "email", value: string, reason?: string) {
  const normalized = normaliseOptOut(deps, kind, value);
  await deps.db.insert(optOuts).values({ kind, value: normalized, reason: reason ?? null }).onConflictDoNothing();
  return { kind, value: normalized };
}

export async function removeOptOut(deps: Pick<Deps, "db" | "config">, kind: "phone" | "email", value: string) {
  // Accept the value as stored or as typed.
  let normalized = value;
  try {
    normalized = normaliseOptOut(deps, kind, value);
  } catch {
    // keep as given
  }
  const removed = await deps.db
    .delete(optOuts)
    .where(and(eq(optOuts.kind, kind), inArray(optOuts.value, [...new Set([value, normalized])])))
    .returning();
  return { kind, value: normalized, removed: removed.length };
}
