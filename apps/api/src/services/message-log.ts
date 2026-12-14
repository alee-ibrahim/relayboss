import { normalizeEmail, normalizePhone } from "@relayboss/shared";
import { and, asc, desc, eq, gte, inArray, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import type { DisplayStatus, MessageDetail, MessageList, MessageListInput } from "../admin/schemas";
import { adminTokens, apiKeys, attachments, deliveries, deliveryEvents, messages } from "../db/schema";
import type { Db } from "../db/client";
import type { Deps } from "../deps";
import { ApiError } from "../lib/errors";
import { contactsByRecipient } from "./contacts";
import { getRates, toDisplay } from "./cost";

/** Admin message log: the paged list and the full view of one message. Shared by the admin API and MCP. */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type DeliveryLike = { status: (typeof deliveries.$inferSelect)["status"]; supersededBy: string | null };

export function displayStatus(d: DeliveryLike): DisplayStatus {
  if (d.supersededBy) return "fallback";
  return d.status === "pending" ? "queued" : d.status;
}

/** Cursor = created_at (microseconds, as Postgres stores it) + id of the last row of a page. */
export function encodeCursor(createdAt: string, id: string): string {
  return Buffer.from(`${createdAt}|${id}`, "utf8").toString("base64url");
}

export function decodeCursor(cursor: string): { createdAt: string; id: string } {
  const raw = Buffer.from(cursor, "base64url").toString("utf8");
  const [createdAt, id] = raw.split("|");
  if (!createdAt || !id || !UUID.test(id) || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,6})?Z$/.test(createdAt)) {
    throw new ApiError(400, "invalid_cursor", "invalid cursor");
  }
  return { createdAt, id };
}

/** Filter on the message's deliveries (channel and/or delivery state). */
function deliveryFilter(channel?: string, state?: DisplayStatus): SQL | undefined {
  if (!channel && !state) return undefined;
  const conds: SQL[] = [sql`${deliveries.messageId} = ${messages.id}`];
  if (channel) conds.push(sql`${deliveries.channel} = ${channel}`);
  if (state === "fallback") conds.push(sql`${deliveries.supersededBy} is not null`);
  else if (state) {
    conds.push(sql`${deliveries.status} = ${state === "queued" ? "pending" : state}`);
    conds.push(sql`${deliveries.supersededBy} is null`);
  }
  return sql`exists (select 1 from ${deliveries} where ${sql.join(conds, sql` and `)})`;
}

/** Exact-match search: message id or Entra object id (to.user), email, phone (normalised) or idempotency key. All indexed. */
function searchFilter(deps: Pick<Deps, "config">, q: string): SQL {
  if (UUID.test(q)) return or(eq(messages.id, q.toLowerCase()), eq(messages.toUser, q.toLowerCase()))!;
  if (q.includes("@")) return eq(messages.toEmail, normalizeEmail(q));
  const phone = normalizePhone(q, { defaultCountryCode: deps.config.DEFAULT_COUNTRY_CODE, localLength: deps.config.LOCAL_NUMBER_LENGTH });
  return phone ? or(eq(messages.toPhone, phone), eq(messages.idempotencyKey, q))! : eq(messages.idempotencyKey, q);
}

export function messageListConditions(deps: Pick<Deps, "config">, q: MessageListInput): SQL[] {
  const conds: SQL[] = [];
  if (q.app) conds.push(eq(messages.appId, q.app));
  if (q.status) conds.push(eq(messages.status, q.status));
  if (q.search) {
    const like = `%${q.search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    conds.push(sql`(${messages.content}->>'subject' ilike ${like} or ${messages.content}->>'text' ilike ${like})`);
  }
  if (q.from) conds.push(gte(messages.createdAt, new Date(q.from)));
  if (q.to) conds.push(lt(messages.createdAt, new Date(q.to)));
  if (q.q) conds.push(searchFilter(deps, q.q));
  const d = deliveryFilter(q.channel, q.delivery_status);
  if (d) conds.push(d);
  if (q.cursor) {
    const c = decodeCursor(q.cursor);
    // Row comparison walks the (created_at, id) index backwards.
    conds.push(sql`(${messages.createdAt}, ${messages.id}) < (${c.createdAt}::timestamptz, ${c.id}::uuid)`);
  }
  return conds;
}

export function messageListQuery(db: Db, deps: Pick<Deps, "config">, q: MessageListInput, extra?: SQL) {
  const conds = messageListConditions(deps, q);
  if (extra) conds.push(extra);
  return db
    .select({
      id: messages.id,
      createdAt: messages.createdAt,
      // Full microsecond precision for the cursor (a JS Date keeps only milliseconds).
      cursorAt: sql<string>`to_char(${messages.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      appId: messages.appId,
      subject: sql<string | null>`coalesce(${messages.content}->>'subject', left(${messages.content}->>'text', 80))`,
      status: messages.status,
      toPhone: messages.toPhone,
      toEmail: messages.toEmail,
      toUser: messages.toUser,
      senders: messages.senders,
    })
    .from(messages)
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(messages.createdAt), desc(messages.id))
    .limit(q.limit + 1);
}

/** `extra`: one more condition on messages (e.g. a contact's phone or email), for internal callers. */
export async function listMessages(deps: Pick<Deps, "db" | "config">, q: MessageListInput, extra?: SQL): Promise<MessageList> {
  const rows = await messageListQuery(deps.db, deps, q, extra);
  const page = rows.slice(0, q.limit);
  const ds = page.length
    ? await deps.db
        .select({
          id: deliveries.id,
          messageId: deliveries.messageId,
          channel: deliveries.channel,
          status: deliveries.status,
          supersededBy: deliveries.supersededBy,
        })
        .from(deliveries)
        .where(
          inArray(
            deliveries.messageId,
            page.map((r) => r.id),
          ),
        )
        .orderBy(asc(deliveries.createdAt))
    : [];
  const contactOf = page.length
    ? await contactsByRecipient(
        deps,
        page.map((m) => m.toPhone),
        page.map((m) => m.toEmail),
        page.map((m) => m.toUser),
      )
    : () => null;
  const last = page[page.length - 1];
  return {
    items: page.map((m) => ({
      id: m.id,
      created_at: m.createdAt.toISOString(),
      app: m.appId,
      subject: m.subject,
      status: m.status,
      to_phone: m.toPhone,
      to_email: m.toEmail,
      to_user: m.toUser,
      contact: contactOf(m.toPhone, m.toEmail, m.toUser),
      senders: m.senders,
      channels: ds
        .filter((d) => d.messageId === m.id)
        .map((d) => ({ delivery_id: d.id, channel: d.channel, status: displayStatus(d) })),
    })),
    next_cursor: rows.length > q.limit && last ? encodeCursor(last.cursorAt, last.id) : null,
  };
}

export async function getMessageLogDetail(deps: Pick<Deps, "db" | "config">, id: string): Promise<MessageDetail | null> {
  const [row] = await deps.db
    .select({
      m: messages,
      key: { id: apiKeys.id, name: apiKeys.name, prefix: apiKeys.prefix },
      token: { id: adminTokens.id, name: adminTokens.name, prefix: adminTokens.prefix },
    })
    .from(messages)
    .leftJoin(apiKeys, eq(apiKeys.id, messages.apiKeyId))
    .leftJoin(adminTokens, eq(adminTokens.id, messages.adminTokenId))
    .where(eq(messages.id, id));
  if (!row) return null;
  const m = row.m;
  const ds = await deps.db.select().from(deliveries).where(eq(deliveries.messageId, id)).orderBy(asc(deliveries.createdAt));
  const ids = ds.map((d) => d.id);
  const events = ids.length
    ? await deps.db
        .select()
        .from(deliveryEvents)
        .where(inArray(deliveryEvents.deliveryId, ids))
        .orderBy(asc(deliveryEvents.at), asc(deliveryEvents.id))
    : [];
  const attIds = m.attachments.map((a) => a.id);
  const live = attIds.length
    ? await deps.db
        .select({ id: attachments.id })
        .from(attachments)
        .where(and(inArray(attachments.id, attIds), isNull(attachments.deletedAt)))
    : [];
  const liveIds = new Set(live.map((a) => a.id));
  const fallbackFor = new Map(ds.filter((d) => d.supersededBy).map((d) => [d.supersededBy!, d.id]));
  const channelOf = new Map(ds.map((d) => [d.id, d.channel]));
  const redacted = Boolean(m.redactedAt) || deps.config.MESSAGE_CONTENT_REDACT;
  const rates = ds.some((d) => d.costSource) ? await getRates(deps) : null;
  const contact = (await contactsByRecipient(deps, [m.toPhone], [m.toEmail], [m.toUser]))(m.toPhone, m.toEmail, m.toUser);

  return {
    id: m.id,
    app: m.appId,
    content: redacted ? null : (m.content ?? null),
    status: m.status,
    created_at: m.createdAt.toISOString(),
    updated_at: m.updatedAt.toISOString(),
    to_phone: m.toPhone,
    to_email: m.toEmail,
    to_user: m.toUser,
    contact,
    requested_channels: m.requestedChannels,
    sms_fallback: m.smsFallback,
    senders: m.senders,
    redacted,
    redacted_at: m.redactedAt?.toISOString() ?? null,
    idempotency_key: m.idempotencyKey,
    api_key: row.key,
    admin_token: row.token,
    attachments: m.attachments.map((a) => ({
      id: a.id,
      filename: a.filename,
      content_type: a.contentType,
      size: a.size,
      sha256: a.sha256,
      available: liveIds.has(a.id),
    })),
    deliveries: ds.map((d) => ({
      id: d.id,
      channel: d.channel,
      status: d.status,
      display_status: displayStatus(d),
      provider: d.provider,
      provider_message_id: d.providerMessageId,
      reason: d.reason,
      error: d.error,
      error_code: d.errorCode ?? null,
      attempts: d.attempts,
      fallback_for: fallbackFor.get(d.id) ?? null,
      superseded_by: d.supersededBy,
      created_at: d.createdAt.toISOString(),
      updated_at: d.updatedAt.toISOString(),
      sent_at: d.sentAt?.toISOString() ?? null,
      delivered_at: d.deliveredAt?.toISOString() ?? null,
      content: d.content,
      provider_response: d.providerResponse,
      cost:
        d.costSource && d.costAmount !== null
          ? {
              amount: d.costAmount,
              currency: d.costCurrency ?? "",
              source: d.costSource,
              units: d.units ?? 0,
              detail: { ...d.costDetail },
              display_amount: rates ? (toDisplay(rates, d.costAmount, d.costCurrency) ?? null) : null,
              display_currency: rates?.display_currency ?? null,
            }
          : null,
    })),
    events: events.map((e) => ({
      id: e.id,
      delivery_id: e.deliveryId,
      channel: channelOf.get(e.deliveryId) ?? null,
      status: e.status,
      detail: e.detail,
      at: e.at.toISOString(),
    })),
  };
}

/** An attachment of a message, for the admin download. Null when unknown or past retention. */
export async function messageAttachment(deps: Pick<Deps, "db">, messageId: string, attachmentId: string) {
  const [m] = await deps.db.select({ attachments: messages.attachments }).from(messages).where(eq(messages.id, messageId));
  if (!m) throw new ApiError(404, "not_found", "message not found");
  if (!m.attachments.some((a) => a.id === attachmentId)) throw new ApiError(404, "not_found", "attachment not found");
  const [row] = await deps.db
    .select()
    .from(attachments)
    .where(and(eq(attachments.id, attachmentId), isNull(attachments.deletedAt)));
  return row ?? null;
}
