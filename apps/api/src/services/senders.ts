import { normalizeEmail } from "@relayboss/shared";
import { and, asc, eq } from "drizzle-orm";
import type { Config } from "../config";
import { appSenders, type MessageSenders } from "../db/schema";
import type { Deps } from "../deps";
import { ApiError } from "../lib/errors";

export type SenderRow = typeof appSenders.$inferSelect;
export type SenderChannel = SenderRow["channel"];

/** MsgOwl-style alphanumeric sender IDs: 3-11 letters, digits, spaces, dots, dashes. */
export const SMS_SENDER_ID_RE = /^[A-Za-z0-9 .-]{3,11}$/;

/** Address part of "Name <addr@example.com>" or "addr@example.com", lower-cased. */
export function emailAddressOf(value: string | undefined | null): string | null {
  if (!value) return null;
  const m = value.match(/<([^>]+)>/);
  const address = normalizeEmail(m?.[1] ?? value);
  return /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(address) ? address : null;
}

/** Display name of "Name <addr@example.com>" (quotes removed), or undefined. */
export function emailNameOf(value: string | undefined | null): string | undefined {
  const m = value?.match(/^\s*"?([^"<]*?)"?\s*<[^>]+>\s*$/);
  return m?.[1]?.trim() || undefined;
}

export function domainOf(address: string): string {
  return address.slice(address.lastIndexOf("@") + 1).toLowerCase();
}

/** Domains app email senders may use: EMAIL_ALLOWED_DOMAINS, or the domain of EMAIL_FROM when that is empty. */
export function allowedEmailDomains(config: Pick<Config, "EMAIL_ALLOWED_DOMAINS" | "EMAIL_FROM">): string[] {
  const list = config.EMAIL_ALLOWED_DOMAINS.split(",")
    .map((d) => d.trim().toLowerCase().replace(/^@/, ""))
    .filter(Boolean);
  if (list.length) return list;
  const fallback = emailAddressOf(config.EMAIL_FROM);
  return fallback ? [domainOf(fallback)] : [];
}

export function isEmailDomainAllowed(address: string, config: Pick<Config, "EMAIL_ALLOWED_DOMAINS" | "EMAIL_FROM">): boolean {
  return allowedEmailDomains(config).includes(domainOf(address));
}

export interface ResolveSendersInput {
  app: { id: string; whatsappSender: string | null };
  senders: Pick<SenderRow, "channel" | "value" | "displayName" | "replyTo" | "isDefault">[];
  from?: { email?: string; sms?: string };
  config: Pick<Config, "EMAIL_ALLOWED_DOMAINS" | "EMAIL_FROM">;
}

/**
 * Pick the senders for one message: the request's `from`, else the app's default. Missing entries mean the global defaults.
 * A requested sender that is not on the app's list is refused (403).
 */
export function resolveSenders(input: ResolveSendersInput): MessageSenders {
  const out: MessageSenders = {};
  const emails = input.senders.filter((s) => s.channel === "email");
  const smsIds = input.senders.filter((s) => s.channel === "sms");

  let email: (typeof emails)[number] | undefined;
  if (input.from?.email) {
    const wanted = emailAddressOf(input.from.email);
    email = emails.find((s) => s.value === wanted);
    if (!email) throw new ApiError(403, "sender_not_allowed", `app ${input.app.id} may not send email as ${input.from.email}`);
  } else {
    email = emails.find((s) => s.isDefault);
  }
  if (email) {
    if (!isEmailDomainAllowed(email.value, input.config)) {
      throw new ApiError(403, "sender_not_allowed", `sender domain ${domainOf(email.value)} is not in EMAIL_ALLOWED_DOMAINS`);
    }
    out.email = { address: email.value, name: email.displayName, replyTo: email.replyTo };
  }

  let sms: (typeof smsIds)[number] | undefined;
  if (input.from?.sms) {
    sms = smsIds.find((s) => s.value === input.from!.sms);
    if (!sms) throw new ApiError(403, "sender_not_allowed", `app ${input.app.id} may not send SMS as ${input.from.sms}`);
  } else {
    sms = smsIds.find((s) => s.isDefault);
  }
  if (sms) out.sms = sms.value;

  if (input.app.whatsappSender) out.whatsapp = input.app.whatsappSender;
  return out;
}

export async function listSenders(deps: Pick<Deps, "db">, appId?: string) {
  return deps.db
    .select()
    .from(appSenders)
    .where(appId ? eq(appSenders.appId, appId) : undefined)
    .orderBy(asc(appSenders.appId), asc(appSenders.channel), asc(appSenders.value));
}

export interface NewSender {
  channel: SenderChannel;
  value: string;
  displayName?: string | null;
  replyTo?: string | null;
  isDefault?: boolean;
}

/** Validate and normalise a sender before it is stored. */
export function normaliseSender(s: NewSender, config: Pick<Config, "EMAIL_ALLOWED_DOMAINS" | "EMAIL_FROM">): NewSender {
  if (s.channel === "email") {
    const address = emailAddressOf(s.value);
    if (!address) throw new ApiError(422, "invalid_sender", "not a valid email address");
    if (!isEmailDomainAllowed(address, config)) {
      throw new ApiError(422, "domain_not_allowed", `domain ${domainOf(address)} is not in EMAIL_ALLOWED_DOMAINS`);
    }
    const replyTo = s.replyTo ? emailAddressOf(s.replyTo) : null;
    if (s.replyTo && !replyTo) throw new ApiError(422, "invalid_sender", "reply-to is not a valid email address");
    return { ...s, value: address, replyTo, displayName: s.displayName?.trim() || null };
  }
  const id = s.value.trim();
  if (!SMS_SENDER_ID_RE.test(id)) throw new ApiError(422, "invalid_sender", "SMS sender IDs are 3-11 letters, digits, spaces, dots or dashes");
  return { channel: "sms", value: id, displayName: null, replyTo: null, isDefault: s.isDefault };
}

/** Add a sender; the first sender of a channel (or one marked default) becomes the default. */
export async function addSender(deps: Pick<Deps, "db" | "config">, appId: string, input: NewSender) {
  const s = normaliseSender(input, deps.config);
  return deps.db.transaction(async (tx) => {
    const existing = await tx
      .select({ id: appSenders.id })
      .from(appSenders)
      .where(and(eq(appSenders.appId, appId), eq(appSenders.channel, s.channel)));
    const isDefault = Boolean(s.isDefault) || existing.length === 0;
    if (isDefault) {
      await tx.update(appSenders).set({ isDefault: false }).where(and(eq(appSenders.appId, appId), eq(appSenders.channel, s.channel)));
    }
    const [row] = await tx
      .insert(appSenders)
      .values({ appId, channel: s.channel, value: s.value, displayName: s.displayName ?? null, replyTo: s.replyTo ?? null, isDefault })
      .onConflictDoNothing()
      .returning();
    if (!row) throw new ApiError(409, "exists", "sender already exists");
    return row;
  });
}

export async function setDefaultSender(deps: Pick<Deps, "db">, appId: string, senderId: string) {
  return deps.db.transaction(async (tx) => {
    const [s] = await tx.select().from(appSenders).where(and(eq(appSenders.id, senderId), eq(appSenders.appId, appId)));
    if (!s) throw new ApiError(404, "not_found", "sender not found");
    await tx.update(appSenders).set({ isDefault: false }).where(and(eq(appSenders.appId, appId), eq(appSenders.channel, s.channel)));
    await tx.update(appSenders).set({ isDefault: true }).where(eq(appSenders.id, s.id));
    return { ...s, isDefault: true };
  });
}

/** Change an email sender's display name and reply-to. SMS sender IDs have nothing to edit (remove and add instead). */
export async function updateSender(
  deps: Pick<Deps, "db">,
  appId: string,
  senderId: string,
  patch: { displayName?: string | null; replyTo?: string | null },
) {
  const [s] = await deps.db.select().from(appSenders).where(and(eq(appSenders.id, senderId), eq(appSenders.appId, appId)));
  if (!s) throw new ApiError(404, "not_found", "sender not found");
  if (s.channel !== "email") throw new ApiError(422, "not_editable", "SMS senders have no settings; remove it and add another");
  const set: { displayName?: string | null; replyTo?: string | null } = {};
  if (patch.displayName !== undefined) set.displayName = patch.displayName?.trim() || null;
  if (patch.replyTo !== undefined) {
    const replyTo = patch.replyTo?.trim() ? emailAddressOf(patch.replyTo) : null;
    if (patch.replyTo?.trim() && !replyTo) throw new ApiError(422, "invalid_sender", "reply-to is not a valid email address");
    set.replyTo = replyTo;
  }
  if (Object.keys(set).length === 0) return s;
  const [row] = await deps.db.update(appSenders).set(set).where(eq(appSenders.id, s.id)).returning();
  return row ?? { ...s, ...set };
}

export async function removeSender(deps: Pick<Deps, "db">, appId: string, senderId: string) {
  await deps.db.delete(appSenders).where(and(eq(appSenders.id, senderId), eq(appSenders.appId, appId)));
}

export function senderView(s: SenderRow) {
  return {
    id: s.id,
    appId: s.appId,
    channel: s.channel,
    value: s.value,
    displayName: s.displayName,
    replyTo: s.replyTo,
    isDefault: s.isDefault,
  };
}
