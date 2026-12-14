import { checkSmsLength } from "@relayboss/shared";
import { randomUUID } from "node:crypto";
import { and, arrayContains, count, desc, eq, inArray, isNotNull, isNull, lt, or, type SQL } from "drizzle-orm";
import { apiKeys, apps, inboxItems, messages } from "../db/schema";
import type { Deps } from "../deps";
import { ApiError } from "../lib/errors";
import { normaliseEntraOid, recipientByEntraOid } from "./contacts";
import type { MessageView } from "./message-view";
import {
  createMessage,
  getMessage,
  QUEUES,
  viewMessage,
  type AppRow,
  type InboxEventType,
  type InboxNotifyJob,
  type SendOptions,
} from "./messages";
import { countDevices } from "./push";

/**
 * Notifications to a person (POST /v1/notifications) and their inbox. A notification is a message addressed to
 * `to.user` plus an inbox item: approvals go by WhatsApp (SMS fallback) and push, everything else by push only;
 * the inbox item is always created. The front app (the app with an inbox:proxy key) reads and marks the inbox on
 * the person's behalf and gets inbox.created / inbox.read webhooks.
 */

export type InboxItemRow = typeof inboxItems.$inferSelect;

export function inboxItemView(r: InboxItemRow, appName: string) {
  return {
    id: r.id,
    notification: r.messageId,
    app: r.appId,
    app_name: appName,
    kind: r.kind,
    approval: r.approval,
    /** Null after the content retention period. */
    title: r.title,
    text: r.text,
    link: r.link,
    group: r.groupKey,
    created_at: r.createdAt.toISOString(),
    read_at: r.readAt?.toISOString() ?? null,
  };
}
export type InboxItemView = ReturnType<typeof inboxItemView>;

// ---------------------------------------------------------------------------------------------------------------
// Links

/** 422 link_not_allowed unless the link is on the app's link origin (none set = no links). */
export function checkLink(app: Pick<AppRow, "id" | "linkOrigin">, link: string | null | undefined): string | null {
  if (!link) return null;
  let origin: string | null = null;
  try {
    origin = new URL(link).origin;
  } catch {
    origin = null;
  }
  const allowed = app.linkOrigin ? safeOrigin(app.linkOrigin) : null;
  if (!origin || !allowed || origin !== allowed) {
    const message = allowed
      ? `The link must be on ${allowed}, the link origin of app "${app.id}".`
      : `App "${app.id}" has no link origin, so its notifications cannot carry links.`;
    throw new ApiError(422, "link_not_allowed", message, {
      link_origin: allowed,
      errors: [{ field: "body.link", code: "link_not_allowed", message }],
    });
  }
  return link;
}

/** Origin of an http(s) URL (scheme, host, port), or null. Used to store and compare an app's link origin. */
export function safeOrigin(url: string): string | null {
  try {
    const u = new URL(url.trim());
    return u.protocol === "https:" || u.protocol === "http:" ? u.origin : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Sending

export interface NotificationInput {
  to: { user: string };
  approval?: boolean;
  kind: string;
  title: string;
  text: string;
  link?: string | null;
  group?: string | null;
  sensitive?: boolean;
  whatsapp?: { text?: string | null } | null;
  idempotencyKey?: string;
}

export interface NotificationView {
  id: string;
  object: "notification";
  app: string;
  user: string;
  approval: boolean;
  status: MessageView["status"];
  inbox_item: string;
  /** When the person (or the sending app) marked the inbox item read. */
  read_at: string | null;
  channels: Array<{ channel: MessageView["channels"][number]["channel"]; status: MessageView["channels"][number]["status"]; devices?: number }>;
  created_at: string;
  links: { self: string };
}

export function notificationView(m: MessageView, item: InboxItemRow): NotificationView {
  const devices = m.plan.find((p) => p.channel === "push")?.devices ?? 0;
  return {
    id: m.id,
    object: "notification",
    app: m.app,
    user: item.userOid,
    approval: item.approval,
    status: m.status,
    inbox_item: item.id,
    read_at: item.readAt?.toISOString() ?? null,
    // Channels that exist (an SMS fallback shows up once it is created).
    channels: m.channels
      .filter((c) => c.id !== null)
      .map((c) => (c.channel === "push" ? { channel: c.channel, status: c.status, devices } : { channel: c.channel, status: c.status })),
    created_at: m.created_at,
    links: { self: m.links.self.replace(/\/v1\/messages\//, "/v1/notifications/") },
  };
}

/** Approval text for WhatsApp (and SMS): title, text and link. */
export function approvalText(input: Pick<NotificationInput, "title" | "text" | "link">): string {
  return [input.title, input.text, input.link].filter(Boolean).join("\n");
}

/** The SMS fallback of an approval: the full text when it fits SMS_MAX_SEGMENTS, else title and link, else the title. */
export function approvalSmsText(config: Pick<Deps["config"], "SMS_MAX_SEGMENTS">, candidates: string[]): string {
  for (const c of candidates) if (checkSmsLength(c, config.SMS_MAX_SEGMENTS).ok) return c;
  return candidates[candidates.length - 1]!;
}

/**
 * Send a notification to a person. A repeat with the same Idempotency-Key and body returns the original
 * (`created: false`); another body with the same key is a 409 idempotency_conflict.
 */
export async function createNotification(
  deps: Deps,
  app: AppRow,
  input: NotificationInput,
  options: Pick<SendOptions, "allowedChannels" | "apiKeyId"> = {},
): Promise<{ view: NotificationView; created: boolean }> {
  const user = normaliseEntraOid(input.to.user, "to.user");
  if (!user) throw new ApiError(422, "unknown_user", "Give the person's Entra object id in to.user.");
  const approval = input.approval ?? false;
  const link = checkLink(app, input.link);

  // A replay skips the recipient checks: the original answer comes back even if the person changed since.
  const replay = input.idempotencyKey
    ? (
        await deps.db
          .select({ id: messages.id })
          .from(messages)
          .where(and(eq(messages.appId, app.id), eq(messages.idempotencyKey, input.idempotencyKey)))
      )[0]
    : undefined;
  if (!replay) {
    const devices = await countDevices(deps, user);
    // 422 unknown_user when there is neither a contact nor a device.
    const person = await recipientByEntraOid(deps, user, { optional: devices > 0 });
    if (approval && !person.phone) {
      throw new ApiError(422, "no_recipient", "An approval goes by WhatsApp, but the person's contact has no phone number.", {
        errors: [{ field: "body.approval", code: "no_phone", message: "The contact has no phone number; send with approval false for push and inbox only." }],
      });
    }
  }

  const full = approvalText({ title: input.title, text: input.text, link });
  const waText = input.whatsapp?.text?.trim() || null;
  const made: { item?: InboxItemRow } = {};
  const { view, created } = await createMessage(
    deps,
    app,
    {
      to: { user },
      content: {
        text: approval ? full : input.text,
        ...(approval
          ? {
              whatsapp: waText ?? undefined,
              sms: approvalSmsText(deps.config, [waText ?? full, [input.title, link].filter(Boolean).join("\n"), input.title]),
            }
          : {}),
        push: { title: input.title, text: input.text, link: link ?? undefined, tag: input.group ?? undefined },
      },
      // Approvals: WhatsApp (SMS fallback) and push, routed like POST /v1/messages; no email (no subject).
      // Everything else: push only, never WhatsApp.
      channels: approval ? "auto" : ["push"],
      attachments: [],
      idempotencyKey: input.idempotencyKey,
      notification: {
        kind: input.kind,
        approval,
        group: input.group ?? null,
        sensitive: input.sensitive ?? false,
        whatsapp: approval ? waText : null,
      },
    },
    {
      ...options,
      skipEmail: true,
      onCreate: async (tx, m) => {
        [made.item] = await tx
          .insert(inboxItems)
          .values({
            userOid: user,
            appId: app.id,
            messageId: m.id,
            kind: input.kind,
            approval,
            title: input.title,
            text: input.text,
            link,
            groupKey: input.group ?? null,
            sensitive: input.sensitive ?? false,
            // Millisecond precision, like the inbox cursor.
            createdAt: new Date(),
          })
          .returning();
      },
    },
  );
  if (created && made.item) {
    const unread = await unreadCount(deps, user);
    await queueInboxEvents(deps, "inbox.created", [made.item], user, unread);
    return { view: notificationView(view, made.item), created };
  }
  const [existing] = await deps.db.select().from(inboxItems).where(eq(inboxItems.messageId, view.id));
  // A plain message sent with this Idempotency-Key earlier: the request hash differs, so createMessage threw 409.
  if (!existing) throw new ApiError(409, "idempotency_conflict", `Idempotency-Key "${input.idempotencyKey}" was used for a message, not a notification.`, { message_id: view.id });
  return { view: notificationView(view, existing), created: false };
}

/** A notification of this app, as POST /v1/notifications answered it (with the current status). */
export async function getNotification(deps: Pick<Deps, "db" | "config">, id: string, appId: string): Promise<NotificationView | null> {
  const [item] = await deps.db
    .select()
    .from(inboxItems)
    .where(and(eq(inboxItems.messageId, id), eq(inboxItems.appId, appId)));
  if (!item) return null;
  const full = await getMessage(deps, id, appId);
  if (!full) return null;
  return notificationView(viewMessage(deps, full), item);
}

/** The sending app marks its notification read (the person acted in the app). Null when it is not the app's. */
export async function markNotificationRead(deps: Pick<Deps, "db" | "config" | "queue">, id: string, appId: string): Promise<NotificationView | null> {
  const [item] = await deps.db
    .select()
    .from(inboxItems)
    .where(and(eq(inboxItems.messageId, id), eq(inboxItems.appId, appId)));
  if (!item) return null;
  const read = await markRead(deps, item.id, item.userOid);
  const full = await getMessage(deps, id, appId);
  if (!full || !read) return null;
  return notificationView(viewMessage(deps, full), { ...item, readAt: new Date(read.item.read_at!) });
}

/**
 * The sending app marks all of a person's unread items from this app with this group read (the person read the
 * conversation in the app). Only `marked` comes back: the person's unread count over other apps is not the app's.
 */
export async function markNotificationGroupRead(
  deps: Pick<Deps, "db" | "queue">,
  appId: string,
  user: string,
  group: string,
): Promise<{ marked: number }> {
  const { marked } = await markAllRead(deps, user, appId, group);
  return { marked };
}

// ---------------------------------------------------------------------------------------------------------------
// Inbox

export interface InboxQuery {
  user: string;
  limit?: number;
  cursor?: string;
  unread?: boolean;
  app?: string;
  approval?: boolean;
}

interface Cursor {
  t: string;
  id: string;
}

export function encodeCursor(row: Pick<InboxItemRow, "createdAt" | "id">): string {
  return Buffer.from(JSON.stringify({ t: row.createdAt.toISOString(), id: row.id } satisfies Cursor)).toString("base64url");
}

export function decodeCursor(cursor: string): Cursor {
  try {
    const c = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Cursor;
    if (typeof c?.t === "string" && typeof c?.id === "string" && !Number.isNaN(Date.parse(c.t)) && /^[0-9a-f-]{36}$/i.test(c.id)) return c;
  } catch {
    // fall through
  }
  throw new ApiError(400, "invalid_cursor", "The cursor is not one RelayBoss gave out.", {
    errors: [{ field: "query.cursor", code: "invalid_cursor", message: "Pass next_cursor from the previous page unchanged." }],
  });
}

/** All of a person's unread items (the badge). */
export async function unreadCount(deps: Pick<Deps, "db">, user: string): Promise<number> {
  const [row] = await deps.db
    .select({ n: count() })
    .from(inboxItems)
    .where(and(eq(inboxItems.userOid, user), isNull(inboxItems.readAt)));
  return Number(row?.n ?? 0);
}

function personOf(user: string): string {
  const oid = normaliseEntraOid(user, "user");
  if (!oid) throw new ApiError(400, "validation_failed", "user: Required.", { errors: [{ field: "user", code: "required", message: "Required." }] });
  return oid;
}

/** A person's inbox, newest first, with the unread count over everything (filters and cursor ignored). */
export async function listInbox(
  deps: Pick<Deps, "db">,
  q: InboxQuery,
): Promise<{ items: InboxItemView[]; unread_count: number; next_cursor: string | null }> {
  const user = personOf(q.user);
  const limit = Math.min(Math.max(q.limit ?? 30, 1), 100);
  const where: SQL[] = [eq(inboxItems.userOid, user)];
  if (q.unread) where.push(isNull(inboxItems.readAt));
  if (q.app) where.push(eq(inboxItems.appId, q.app));
  if (q.approval) where.push(eq(inboxItems.approval, true));
  if (q.cursor) {
    const c = decodeCursor(q.cursor);
    const t = new Date(c.t);
    where.push(or(lt(inboxItems.createdAt, t), and(eq(inboxItems.createdAt, t), lt(inboxItems.id, c.id)))!);
  }
  const rows = await deps.db
    .select({ i: inboxItems, appName: apps.name })
    .from(inboxItems)
    .innerJoin(apps, eq(apps.id, inboxItems.appId))
    .where(and(...where))
    .orderBy(desc(inboxItems.createdAt), desc(inboxItems.id))
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    items: page.map((r) => inboxItemView(r.i, r.appName)),
    unread_count: await unreadCount(deps, user),
    next_cursor: rows.length > limit && last ? encodeCursor(last.i) : null,
  };
}

/** Mark one of a person's items read (keeps the first read_at). Null when the item is not theirs. */
export async function markRead(
  deps: Pick<Deps, "db" | "queue">,
  id: string,
  user: string,
): Promise<{ item: InboxItemView; unread_count: number } | null> {
  const oid = personOf(user);
  const marked = await deps.db
    .update(inboxItems)
    .set({ readAt: new Date() })
    .where(and(eq(inboxItems.id, id), eq(inboxItems.userOid, oid), isNull(inboxItems.readAt)))
    .returning();
  const [row] = await deps.db
    .select({ i: inboxItems, appName: apps.name })
    .from(inboxItems)
    .innerJoin(apps, eq(apps.id, inboxItems.appId))
    .where(and(eq(inboxItems.id, id), eq(inboxItems.userOid, oid)));
  if (!row) return null;
  const unread = await unreadCount(deps, oid);
  if (marked.length) await queueInboxEvents(deps, "inbox.read", marked, oid, unread);
  return { item: inboxItemView(row.i, row.appName), unread_count: unread };
}

/** Mark all of a person's unread items read, or one app's (and, with `group`, only that group of the app). */
export async function markAllRead(
  deps: Pick<Deps, "db" | "queue">,
  user: string,
  app?: string,
  group?: string,
): Promise<{ marked: number; unread_count: number }> {
  const oid = personOf(user);
  const where = [eq(inboxItems.userOid, oid), isNull(inboxItems.readAt)];
  if (app) where.push(eq(inboxItems.appId, app));
  if (group !== undefined) where.push(eq(inboxItems.groupKey, group));
  const marked = await deps.db
    .update(inboxItems)
    .set({ readAt: new Date() })
    .where(and(...where))
    .returning();
  const unread = await unreadCount(deps, oid);
  if (marked.length) await queueInboxEvents(deps, "inbox.read", marked, oid, unread);
  return { marked: marked.length, unread_count: unread };
}

/** Apps that front people: enabled, with a status webhook URL and an active key with inbox:proxy. */
export async function frontApps(deps: Pick<Deps, "db">): Promise<string[]> {
  const rows = await deps.db
    .select({ id: apps.id })
    .from(apps)
    .innerJoin(apiKeys, eq(apiKeys.appId, apps.id))
    .where(and(eq(apps.disabled, false), isNotNull(apps.statusWebhookUrl), isNull(apiKeys.revokedAt), arrayContains(apiKeys.scopes, ["inbox:proxy"])))
    .groupBy(apps.id);
  return rows.map((r) => r.id);
}

/** Queue an inbox webhook per item for every front app. Event ids are fixed here so retries carry the same id. */
export async function queueInboxEvents(
  deps: Pick<Deps, "db" | "queue">,
  type: InboxEventType,
  items: ReadonlyArray<Pick<InboxItemRow, "id" | "messageId">>,
  user: string,
  unread: number,
): Promise<void> {
  if (!items.length) return;
  const targets = await frontApps(deps);
  const at = new Date().toISOString();
  for (const appId of targets) {
    for (const item of items) {
      const job: InboxNotifyJob = { eventId: `evt_${randomUUID()}`, type, appId, itemId: item.id, messageId: item.messageId, user, unreadCount: unread, at };
      await deps.queue.send(QUEUES.notifyApp, job, { singletonKey: `${item.id}:${type}:${appId}` });
    }
  }
}

/** Load inbox items with their app names (webhooks). */
export async function inboxItemsByIds(deps: Pick<Deps, "db">, ids: string[]): Promise<InboxItemView[]> {
  if (!ids.length) return [];
  const rows = await deps.db
    .select({ i: inboxItems, appName: apps.name })
    .from(inboxItems)
    .innerJoin(apps, eq(apps.id, inboxItems.appId))
    .where(inArray(inboxItems.id, ids));
  return rows.map((r) => inboxItemView(r.i, r.appName));
}
