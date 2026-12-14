import { NOT_OPTED_OUT, normalizeEmail, normalizePhone, type AddressChannel, type OptedOut } from "@relayboss/shared";
import { and, desc, eq, ilike, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { apps, contacts, optOuts } from "../db/schema";
import type { Deps } from "../deps";
import { ApiError } from "../lib/errors";

/**
 * Recipient opt-outs, scoped by app (null = every app) and channel (null = every channel the address can get).
 * Shared by the admin API, the app API (/v1/opt-outs), MCP tools, routing and the delivery job.
 */

export const OPT_OUT_KINDS = ["phone", "email"] as const;
export type OptOutKind = (typeof OPT_OUT_KINDS)[number];
export type OptOutRow = typeof optOuts.$inferSelect;

/** Channels an address of this kind can be messaged on. */
export function channelsOf(kind: OptOutKind): AddressChannel[] {
  return kind === "email" ? ["email"] : ["whatsapp", "sms"];
}

export function normaliseOptOut(deps: Pick<Deps, "config">, kind: OptOutKind, value: string): string {
  const normalized =
    kind === "email"
      ? normalizeEmail(value)
      : normalizePhone(value, { defaultCountryCode: deps.config.DEFAULT_COUNTRY_CODE, localLength: deps.config.LOCAL_NUMBER_LENGTH });
  if (!normalized) {
    throw new ApiError(422, "invalid_value", kind === "email" ? "not a valid email address" : "not a valid phone number", {
      errors: [{ field: "body.value", code: kind === "email" ? "invalid_email" : "invalid_phone", message: "Not valid." }],
    });
  }
  return normalized;
}

/**
 * The channel as stored: null for "every channel". An email address has one channel, so its opt-outs are always
 * stored with channel null. A phone opt-out cannot name email.
 */
export function scopeChannel(kind: OptOutKind, channel: AddressChannel | null | undefined): AddressChannel | null {
  if (!channel || (kind === "email" && channel === "email")) return null;
  if (!channelsOf(kind).includes(channel)) {
    throw new ApiError(422, "invalid_value", `a ${kind} opt-out cannot be for ${channel}`, {
      errors: [{ field: "body.channel", code: "invalid_channel", message: `Use ${channelsOf(kind).join(" or ")}, or leave it out for all.` }],
    });
  }
  return channel;
}

/**
 * Which channels the matching opt-out rows block, after the app's locked channels (which ignore opt-outs).
 * Rows must already be limited to the recipient and to this app or every app.
 */
export function effectiveOptOuts(rows: ReadonlyArray<Pick<OptOutRow, "kind" | "channel">>, locked: readonly AddressChannel[] = []): OptedOut {
  const out: OptedOut = { ...NOT_OPTED_OUT };
  for (const r of rows) {
    for (const c of r.channel ? [r.channel] : channelsOf(r.kind)) out[c] = true;
  }
  for (const c of locked) out[c] = false;
  return out;
}

/** Opt-outs that apply to this recipient when `appId` sends, per channel. */
export async function recipientOptOuts(
  deps: Pick<Deps, "db">,
  app: { id: string; optOutLockedChannels?: readonly AddressChannel[] | null },
  phone: string | null,
  email: string | null,
): Promise<OptedOut> {
  const who: SQL[] = [];
  if (phone) who.push(and(eq(optOuts.kind, "phone"), eq(optOuts.value, phone))!);
  if (email) who.push(and(eq(optOuts.kind, "email"), eq(optOuts.value, email))!);
  if (who.length === 0) return { ...NOT_OPTED_OUT };
  const rows = await deps.db
    .select({ kind: optOuts.kind, channel: optOuts.channel })
    .from(optOuts)
    .where(and(or(...who), or(isNull(optOuts.appId), eq(optOuts.appId, app.id))));
  return effectiveOptOuts(rows, app.optOutLockedChannels ?? []);
}

/** Is this delivery's recipient opted out of its channel right now (checked again just before sending)? */
export async function optedOutNow(deps: Pick<Deps, "db">, appId: string, channel: AddressChannel, address: string): Promise<boolean> {
  const [app] = await deps.db.select({ id: apps.id, optOutLockedChannels: apps.optOutLockedChannels }).from(apps).where(eq(apps.id, appId));
  const locked = app?.optOutLockedChannels ?? [];
  if (locked.includes(channel)) return false;
  const opted = await recipientOptOuts(
    deps,
    { id: appId, optOutLockedChannels: locked },
    channel === "email" ? null : address,
    channel === "email" ? address : null,
  );
  return opted[channel];
}

export interface OptOutView {
  id: string;
  kind: OptOutKind;
  value: string;
  /** App it applies to; null = every app. */
  app: string | null;
  /** AddressChannel it applies to; null = every channel the address can get. */
  channel: AddressChannel | null;
  reason: string | null;
  source: "admin" | "app";
  created_at: string;
}

export function optOutView(r: OptOutRow): OptOutView {
  return {
    id: r.id,
    kind: r.kind,
    value: r.value,
    app: r.appId,
    channel: r.channel,
    reason: r.reason,
    source: r.source,
    created_at: r.createdAt.toISOString(),
  };
}

export interface OptOutFilter {
  /** Only this app's opt-outs. */
  app?: string;
  /** Only opt-outs for every app (app null). Ignored when `app` is given. */
  global?: boolean;
  /** Only opt-outs that block this channel (for it, or for every channel of a matching address). */
  channel?: AddressChannel;
  kind?: OptOutKind;
  /** Recipient, exact (as stored). */
  value?: string;
  /** Recipient: substring of the stored number or address (admin list: also the contact's name, or the number's digits). */
  q?: string;
  limit?: number;
}

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (m) => `\\${m}`);

/** Filter conditions; `q` matches the stored value, plus the contact's name and digits of the number when joined. */
function optOutConds(f: OptOutFilter, withContact: boolean): SQL | undefined {
  const conds: SQL[] = [];
  if (f.app) conds.push(eq(optOuts.appId, f.app));
  else if (f.global) conds.push(isNull(optOuts.appId));
  if (f.channel) {
    const kind: OptOutKind = f.channel === "email" ? "email" : "phone";
    conds.push(eq(optOuts.kind, kind));
    if (kind === "phone") conds.push(or(isNull(optOuts.channel), eq(optOuts.channel, f.channel))!);
  }
  if (f.kind) conds.push(eq(optOuts.kind, f.kind));
  if (f.value) conds.push(eq(optOuts.value, f.value));
  const q = f.q?.trim();
  if (q) {
    const any: SQL[] = [ilike(optOuts.value, `%${escapeLike(q)}%`)];
    if (withContact) {
      any.push(ilike(contacts.name, `%${escapeLike(q)}%`));
      // "+1 202 555 0103" or "555-0103" still finds 12025550103.
      const digits = q.replace(/\D/g, "");
      if (digits.length >= 3 && digits !== q) any.push(and(eq(optOuts.kind, "phone"), sql`${optOuts.value} like ${`%${digits}%`}`)!);
    }
    conds.push(any.length > 1 ? or(...any)! : any[0]!);
  }
  return conds.length ? and(...conds) : undefined;
}

export async function listOptOuts(deps: Pick<Deps, "db">, f: OptOutFilter = {}): Promise<OptOutView[]> {
  const rows = await deps.db
    .select()
    .from(optOuts)
    .where(optOutConds(f, false))
    .orderBy(desc(optOuts.createdAt))
    .limit(f.limit ?? 1000);
  return rows.map(optOutView);
}

/** The address-book contact an opt-out's number or address belongs to (admin views only; never sent to apps). */
export interface OptOutContact {
  id: string;
  name: string | null;
  organisation: string | null;
}

export interface AdminOptOutView extends OptOutView {
  /** Display name of the app; null for every-app opt-outs. */
  app_name: string | null;
  contact: OptOutContact | null;
}

/**
 * Admin list: one query, left-joining the contact with the same (normalised, unique) phone number or email address,
 * and the app for its display name. `q` also matches the contact's name.
 */
export function adminOptOutsQuery(deps: Pick<Deps, "db">, f: OptOutFilter = {}) {
  return deps.db
    .select({
      o: optOuts,
      appName: apps.name,
      contactId: contacts.id,
      contactName: contacts.name,
      contactOrganisation: contacts.organisation,
    })
    .from(optOuts)
    .leftJoin(apps, eq(apps.id, optOuts.appId))
    .leftJoin(
      contacts,
      or(
        and(eq(optOuts.kind, "phone"), eq(contacts.phone, optOuts.value)),
        and(eq(optOuts.kind, "email"), eq(contacts.email, optOuts.value)),
      ),
    )
    .where(optOutConds(f, true))
    .orderBy(desc(optOuts.createdAt))
    .limit(f.limit ?? 1000);
}

type AdminOptOutRow = Awaited<ReturnType<typeof adminOptOutsQuery>>[number];

export function adminOptOutView(r: AdminOptOutRow): AdminOptOutView {
  return {
    ...optOutView(r.o),
    app_name: r.appName ?? null,
    contact: r.contactId ? { id: r.contactId, name: r.contactName ?? null, organisation: r.contactOrganisation ?? null } : null,
  };
}

export async function listOptOutsForAdmin(deps: Pick<Deps, "db">, f: OptOutFilter = {}): Promise<AdminOptOutView[]> {
  return (await adminOptOutsQuery(deps, f)).map(adminOptOutView);
}

export interface NewOptOut {
  kind: OptOutKind;
  value: string;
  /** null/undefined = every app. */
  appId?: string | null;
  /** null/undefined = every channel. */
  channel?: AddressChannel | null;
  reason?: string | null;
  source: "admin" | "app";
}

/**
 * Add an opt-out (idempotent: an existing one with the same recipient and scope is returned with `created: false`).
 * An app adding its own opt-out cannot name a channel the app locked.
 */
export async function addOptOut(deps: Pick<Deps, "db" | "config">, input: NewOptOut): Promise<{ optOut: OptOutView; created: boolean }> {
  const value = normaliseOptOut(deps, input.kind, input.value);
  const channel = scopeChannel(input.kind, input.channel);
  const appId = input.appId ?? null;
  if (appId) {
    const [app] = await deps.db.select({ id: apps.id, optOutLockedChannels: apps.optOutLockedChannels }).from(apps).where(eq(apps.id, appId));
    if (!app) throw new ApiError(422, "unknown_app", `no app "${appId}"`);
    if (input.source === "app") {
      const locked = app.optOutLockedChannels ?? [];
      const wanted = channel ? [channel] : channelsOf(input.kind);
      const blocked = wanted.filter((c) => locked.includes(c));
      if (blocked.length === wanted.length) {
        throw new ApiError(409, "opt_out_locked", `This app does not let recipients opt out of ${blocked.join(" and ")}.`, {
          locked_channels: blocked,
        });
      }
    }
  }
  const inserted = await deps.db
    .insert(optOuts)
    .values({ kind: input.kind, value, appId, channel, reason: input.reason ?? null, source: input.source })
    .onConflictDoNothing()
    .returning();
  if (inserted[0]) return { optOut: optOutView(inserted[0]), created: true };
  const [existing] = await deps.db
    .select()
    .from(optOuts)
    .where(
      and(
        eq(optOuts.kind, input.kind),
        eq(optOuts.value, value),
        appId ? eq(optOuts.appId, appId) : isNull(optOuts.appId),
        channel ? eq(optOuts.channel, channel) : isNull(optOuts.channel),
      ),
    );
  if (!existing) throw new ApiError(409, "exists", "the opt-out was changed at the same time; try again");
  return { optOut: optOutView(existing), created: false };
}

/** Remove one opt-out by id; with `appId`, only that app's own. */
export async function removeOptOutById(deps: Pick<Deps, "db">, id: string, appId?: string): Promise<OptOutView | null> {
  const where = appId ? and(eq(optOuts.id, id), eq(optOuts.appId, appId)) : eq(optOuts.id, id);
  const [row] = await deps.db.delete(optOuts).where(where).returning();
  return row ? optOutView(row) : null;
}

/**
 * Remove the opt-out for a recipient with exactly this scope (default: every app, every channel). The value may be
 * given as stored or as typed.
 */
export async function removeOptOut(
  deps: Pick<Deps, "db" | "config">,
  kind: OptOutKind,
  value: string,
  scope: { appId?: string | null; channel?: AddressChannel | null } = {},
) {
  let normalized = value;
  try {
    normalized = normaliseOptOut(deps, kind, value);
  } catch {
    // keep as given
  }
  const channel = scopeChannel(kind, scope.channel);
  const removed = await deps.db
    .delete(optOuts)
    .where(
      and(
        eq(optOuts.kind, kind),
        inArray(optOuts.value, [...new Set([value, normalized])]),
        scope.appId ? eq(optOuts.appId, scope.appId) : isNull(optOuts.appId),
        channel ? eq(optOuts.channel, channel) : isNull(optOuts.channel),
      ),
    )
    .returning();
  return { kind, value: normalized, app: scope.appId ?? null, channel, removed: removed.length };
}
