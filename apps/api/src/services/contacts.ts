import { normalizeEmail, normalizePhone, type DeliveryStatus } from "@relayboss/shared";
import { and, asc, eq, ilike, inArray, ne, or, sql, type SQL } from "drizzle-orm";
import { contacts, messages, whatsappContacts } from "../db/schema";
import type { Deps } from "../deps";
import { ApiError } from "../lib/errors";
import { listMessages } from "./message-log";
import { listOptOuts, type OptOutView } from "./opt-outs";

/**
 * Contacts: the admin's address book (name, phone, email, organisation, notes, Entra object id) and the hand-set
 * "WhatsApp confirmed" flag, which stops the missing-receipt backup SMS for a number whose phone never sends delivery receipts.
 * WhatsApp lookups stay in `whatsapp_contacts` (a cache keyed by phone) and are joined in by phone.
 * Shared by the admin API and the MCP endpoint. Nothing here ever sets the flag on its own.
 */

type ContactRow = typeof contacts.$inferSelect;
type LookupRow = { onWhatsapp: boolean | null; provider: string | null; checkedAt: Date | null };

export function contactView(r: ContactRow, lookup: LookupRow | null) {
  return {
    id: r.id,
    name: r.name,
    phone: r.phone,
    email: r.email,
    organisation: r.organisation,
    notes: r.notes,
    entra_oid: r.entraOid,
    whatsapp:
      lookup && lookup.onWhatsapp !== null && lookup.checkedAt
        ? { on_whatsapp: lookup.onWhatsapp, provider: lookup.provider ?? "", checked_at: lookup.checkedAt.toISOString() }
        : null,
    whatsapp_confirmed: r.whatsappConfirmed,
    whatsapp_confirmed_by: r.whatsappConfirmedBy,
    whatsapp_confirmed_at: r.whatsappConfirmedAt?.toISOString() ?? null,
    created_by: r.createdBy,
    created_at: r.createdAt.toISOString(),
    updated_at: r.updatedAt.toISOString(),
  };
}
export type ContactView = ReturnType<typeof contactView>;

const lookupCols = { onWhatsapp: whatsappContacts.onWhatsapp, provider: whatsappContacts.provider, checkedAt: whatsappContacts.checkedAt };

function selectWithLookup(deps: Pick<Deps, "db">) {
  return deps.db.select({ c: contacts, w: lookupCols }).from(contacts).leftJoin(whatsappContacts, eq(whatsappContacts.phone, contacts.phone));
}

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (m) => `\\${m}`);

export interface ContactFilter {
  /** Name, organisation, email or Entra object id (substring, any case), or digits anywhere in the phone number. */
  q?: string;
  whatsapp_confirmed?: boolean;
  on_whatsapp?: boolean;
  /** Exactly this Entra object id (any case). */
  entra_oid?: string;
  limit?: number;
}

export async function listContacts(deps: Pick<Deps, "db">, f: ContactFilter = {}): Promise<{ items: ContactView[] }> {
  const conds: SQL[] = [];
  const q = f.q?.trim();
  if (q) {
    const text = `%${escapeLike(q)}%`;
    const any: SQL[] = [ilike(contacts.name, text), ilike(contacts.organisation, text), ilike(contacts.email, text), ilike(contacts.entraOid, text)];
    const digits = q.replace(/\D/g, "");
    if (digits.length >= 3) any.push(sql`${contacts.phone} like ${`%${digits}%`}`);
    conds.push(or(...any)!);
  }
  if (f.whatsapp_confirmed !== undefined) conds.push(eq(contacts.whatsappConfirmed, f.whatsapp_confirmed));
  if (f.on_whatsapp !== undefined) conds.push(eq(whatsappContacts.onWhatsapp, f.on_whatsapp));
  if (f.entra_oid !== undefined) conds.push(eq(contacts.entraOid, f.entra_oid.trim().toLowerCase()));
  const rows = await selectWithLookup(deps)
    .where(conds.length ? and(...conds) : undefined)
    // Named contacts A-Z first, then the unnamed ones carried over from the old list.
    .orderBy(sql`${contacts.name} is null`, asc(sql`lower(${contacts.name})`), asc(contacts.phone), asc(contacts.email))
    .limit(Math.min(f.limit ?? 200, 500));
  return { items: rows.map((r) => contactView(r.c, r.w)) };
}

async function findContact(deps: Pick<Deps, "db">, id: string) {
  const [row] = await selectWithLookup(deps).where(eq(contacts.id, id));
  if (!row) throw new ApiError(404, "not_found", "contact not found");
  return row;
}

/** One contact with its opt-outs (by its phone and email, every scope) and the latest messages to it (phone, email or to.user). */
export async function getContact(deps: Pick<Deps, "db" | "config">, id: string, opts: { messages?: number } = {}) {
  const row = await findContact(deps, id);
  const c = row.c;
  const phoneOptOuts: OptOutView[] = c.phone ? await listOptOuts(deps, { kind: "phone", value: c.phone, limit: 100 }) : [];
  const emailOptOuts: OptOutView[] = c.email ? await listOptOuts(deps, { kind: "email", value: c.email, limit: 100 }) : [];
  const to: SQL[] = [];
  if (c.phone) to.push(eq(messages.toPhone, c.phone));
  if (c.email) to.push(eq(messages.toEmail, c.email));
  if (c.entraOid) to.push(eq(messages.toUser, c.entraOid));
  const recent = await listMessages(deps, { limit: opts.messages ?? 10 }, or(...to));
  return {
    ...contactView(c, row.w),
    opt_outs: [...phoneOptOuts, ...emailOptOuts],
    recent_messages: recent.items,
  };
}
export type ContactDetail = Awaited<ReturnType<typeof getContact>>;

/** A contact's Entra object id (null when it has none); 404 for an unknown contact. */
export async function contactEntraOid(deps: Pick<Deps, "db">, id: string): Promise<string | null> {
  const [row] = await deps.db.select({ entraOid: contacts.entraOid }).from(contacts).where(eq(contacts.id, id));
  if (!row) throw new ApiError(404, "not_found", "contact not found");
  return row.entraOid;
}

export interface ContactInput {
  name?: string | null;
  phone?: string | null;
  email?: string | null;
  organisation?: string | null;
  notes?: string | null;
  entra_oid?: string | null;
  whatsapp_confirmed?: boolean;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function invalid(field: string, code: string, message: string): never {
  throw new ApiError(422, "invalid_value", message, { errors: [{ field: `body.${field}`, code, message }] });
}

/** Trimmed text, null when blank; undefined (not given) stays undefined. */
const clean = (v: string | null | undefined) => (v === undefined ? undefined : v?.trim() || null);

export function normaliseContactPhone(deps: Pick<Deps, "config">, phone: string | null | undefined): string | null | undefined {
  const v = clean(phone);
  if (!v) return v;
  const n = normalizePhone(v, { defaultCountryCode: deps.config.DEFAULT_COUNTRY_CODE, localLength: deps.config.LOCAL_NUMBER_LENGTH });
  if (!n) invalid("phone", "invalid_phone", "Not a valid phone number.");
  return n;
}

export function normaliseContactEmail(email: string | null | undefined): string | null | undefined {
  const v = clean(email);
  if (!v) return v;
  const n = normalizeEmail(v);
  if (!EMAIL.test(n)) invalid("email", "invalid_email", "Not a valid email address.");
  return n;
}

/** A Microsoft Entra ID object id: a GUID in 8-4-4-4-12 hex form (any case; stored lower case). */
export const ENTRA_OID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Lower-cased Entra object id; null when blank, undefined when not given; 422 when not a GUID. */
export function normaliseEntraOid(oid: string | null | undefined, field = "entra_oid"): string | null | undefined {
  const v = clean(oid);
  if (!v) return v;
  if (!ENTRA_OID.test(v)) invalid(field, "invalid_entra_oid", "Not an Entra object id (a GUID such as 00000000-0000-0000-0000-000000000000).");
  return v.toLowerCase();
}

/** 409 when another contact already has this phone number, email address or Entra object id. */
async function assertUnique(
  deps: Pick<Deps, "db">,
  phone: string | null | undefined,
  email: string | null | undefined,
  entraOid: string | null | undefined,
  exceptId?: string,
) {
  const who: SQL[] = [];
  if (phone) who.push(eq(contacts.phone, phone));
  if (email) who.push(eq(contacts.email, email));
  if (entraOid) who.push(eq(contacts.entraOid, entraOid));
  if (!who.length) return;
  const [dup] = await deps.db
    .select({ id: contacts.id, name: contacts.name, phone: contacts.phone, email: contacts.email, entraOid: contacts.entraOid })
    .from(contacts)
    .where(exceptId ? and(or(...who), ne(contacts.id, exceptId)) : or(...who))
    .limit(1);
  if (dup) {
    const field = phone && dup.phone === phone ? "phone" : email && dup.email === email ? "email" : "entra_oid";
    const what = field === "phone" ? "phone number" : field === "email" ? "email address" : "Entra object id";
    throw new ApiError(409, "contact_exists", `${dup.name ?? "Another contact"} already has this ${what}.`, {
      contact_id: dup.id,
      errors: [{ field: `body.${field}`, code: "duplicate", message: "Already used by another contact." }],
    });
  }
}

/** A unique violation that slipped past assertUnique (a concurrent write) becomes the same 409. */
function rethrowUnique(err: unknown): never {
  const e = err as { code?: string; cause?: { code?: string } } | null;
  if ((e?.code ?? e?.cause?.code) === "23505") {
    throw new ApiError(409, "contact_exists", "Another contact already has this phone number, email address or Entra object id.");
  }
  throw err;
}

async function getView(deps: Pick<Deps, "db">, id: string): Promise<ContactView | null> {
  const [row] = await selectWithLookup(deps).where(eq(contacts.id, id));
  return row ? contactView(row.c, row.w) : null;
}

export async function createContact(deps: Pick<Deps, "db" | "config">, input: ContactInput, by: string): Promise<ContactView> {
  const name = clean(input.name);
  if (!name) invalid("name", "required", "Give the contact a name.");
  const phone = normaliseContactPhone(deps, input.phone) ?? null;
  const email = normaliseContactEmail(input.email) ?? null;
  const entraOid = normaliseEntraOid(input.entra_oid) ?? null;
  if (!phone && !email) invalid("phone", "required", "Give a phone number, an email address or both.");
  const confirmed = input.whatsapp_confirmed === true;
  if (confirmed && !phone) invalid("whatsapp_confirmed", "no_phone", "WhatsApp confirmed needs a phone number.");
  await assertUnique(deps, phone, email, entraOid);
  const now = new Date();
  const [row] = await deps.db
    .insert(contacts)
    .values({
      name,
      phone,
      email,
      organisation: clean(input.organisation) ?? null,
      notes: clean(input.notes) ?? null,
      entraOid,
      whatsappConfirmed: confirmed,
      ...(confirmed ? { whatsappConfirmedBy: by, whatsappConfirmedAt: now } : {}),
      createdBy: by,
    })
    .returning()
    .catch(rethrowUnique);
  return (await getView(deps, row!.id)) ?? contactView(row!, null);
}

/**
 * Change a contact. Fields left out stay as they are; null or "" clears organisation, notes, Entra object id, phone or email (a
 * contact keeps at least one of phone and email). A new or cleared phone number unticks WhatsApp confirmed, unless
 * the same request ticks it.
 */
export async function updateContact(deps: Pick<Deps, "db" | "config">, id: string, input: ContactInput, by: string): Promise<ContactView> {
  const { c: before } = await findContact(deps, id);
  const set: Partial<typeof contacts.$inferInsert> = {};
  if (input.name !== undefined) {
    const name = clean(input.name);
    if (!name) invalid("name", "required", "Give the contact a name.");
    set.name = name;
  }
  const phone = normaliseContactPhone(deps, input.phone);
  const email = normaliseContactEmail(input.email);
  const entraOid = normaliseEntraOid(input.entra_oid);
  if (phone !== undefined && phone !== before.phone) set.phone = phone;
  if (email !== undefined && email !== before.email) set.email = email;
  if (entraOid !== undefined && entraOid !== before.entraOid) set.entraOid = entraOid;
  if (input.organisation !== undefined) set.organisation = clean(input.organisation);
  if (input.notes !== undefined) set.notes = clean(input.notes);
  const nextPhone = set.phone !== undefined ? set.phone : before.phone;
  const nextEmail = set.email !== undefined ? set.email : before.email;
  if (!nextPhone && !nextEmail) invalid("phone", "required", "A contact needs a phone number, an email address or both.");

  let confirmed = input.whatsapp_confirmed ?? before.whatsappConfirmed;
  if (nextPhone !== before.phone && input.whatsapp_confirmed === undefined) confirmed = false;
  if (confirmed && !nextPhone) invalid("whatsapp_confirmed", "no_phone", "WhatsApp confirmed needs a phone number.");
  if (confirmed !== before.whatsappConfirmed) {
    set.whatsappConfirmed = confirmed;
    set.whatsappConfirmedBy = by;
    set.whatsappConfirmedAt = new Date();
  }
  await assertUnique(deps, set.phone, set.email, set.entraOid, id);
  if (Object.keys(set).length > 0) {
    set.updatedAt = new Date();
    await deps.db.update(contacts).set(set).where(eq(contacts.id, id)).catch(rethrowUnique);
  }
  const view = await getView(deps, id);
  if (!view) throw new ApiError(404, "not_found", "contact not found");
  return view;
}

/** Delete a contact. Its opt-outs stay (they belong to the number or address); WhatsApp confirmed goes with it. */
export async function deleteContact(deps: Pick<Deps, "db">, id: string): Promise<ContactView> {
  const [row] = await deps.db.delete(contacts).where(eq(contacts.id, id)).returning();
  if (!row) throw new ApiError(404, "not_found", "contact not found");
  return contactView(row, null);
}

/**
 * Tick or untick "WhatsApp confirmed" by phone number (MCP and the older admin endpoint). Ticking a number no
 * contact has adds an unnamed contact for it. Takes effect at once, also for WhatsApp messages already waiting for
 * their missing-receipt fallback.
 */
export async function setWhatsappConfirmed(
  deps: Pick<Deps, "db" | "config">,
  phone: string,
  confirmed: boolean,
  by: string,
): Promise<ContactView> {
  const normalized = normalizePhone(phone, { defaultCountryCode: deps.config.DEFAULT_COUNTRY_CODE, localLength: deps.config.LOCAL_NUMBER_LENGTH });
  if (!normalized) invalid("phone", "invalid_phone", "Not a valid phone number.");
  const now = new Date();
  const [row] = await deps.db
    .update(contacts)
    .set({ whatsappConfirmed: confirmed, whatsappConfirmedBy: by, whatsappConfirmedAt: now, updatedAt: now })
    .where(eq(contacts.phone, normalized))
    .returning();
  if (row) return (await getView(deps, row.id)) ?? contactView(row, null);
  if (!confirmed) throw new ApiError(404, "not_found", "no contact has this phone number");
  const [created] = await deps.db
    .insert(contacts)
    .values({ phone: normalized, whatsappConfirmed: true, whatsappConfirmedBy: by, whatsappConfirmedAt: now, createdBy: by })
    .returning()
    .catch(rethrowUnique);
  return (await getView(deps, created!.id)) ?? contactView(created!, null);
}

export async function isWhatsappConfirmed(deps: Pick<Deps, "db">, phone: string): Promise<boolean> {
  const [row] = await deps.db.select({ confirmed: contacts.whatsappConfirmed }).from(contacts).where(eq(contacts.phone, phone));
  return row?.confirmed ?? false;
}

/**
 * The phone number and email address of the contact with this Entra object id (`to.user` on a send).
 * 422 invalid_entra_oid when it is not a GUID, 422 unknown_user when no contact has it (unless `optional`: then no
 * phone and no email, for a person reached by push only). `found` says whether a contact has it.
 */
export async function recipientByEntraOid(
  deps: Pick<Deps, "db">,
  oid: string,
  opts: { optional?: boolean } = {},
): Promise<{ oid: string; phone: string | null; email: string | null; found: boolean }> {
  const normalized = normaliseEntraOid(oid, "to.user");
  if (!normalized) invalid("to.user", "invalid_entra_oid", "Not an Entra object id.");
  const [row] = await deps.db
    .select({ phone: contacts.phone, email: contacts.email })
    .from(contacts)
    .where(eq(contacts.entraOid, normalized))
    .limit(1);
  if (!row && opts.optional) return { oid: normalized, phone: null, email: null, found: false };
  if (!row) {
    throw new ApiError(422, "unknown_user", `No contact has Entra object id ${normalized}.`, {
      errors: [{ field: "body.to.user", code: "unknown_user", message: "No contact has this Entra object id." }],
    });
  }
  return { oid: normalized, ...row, found: true };
}

export interface ContactRef {
  id: string;
  name: string | null;
}

/** Contacts for message recipients, found by Entra object id (to.user), email and phone, in that order. */
export async function contactsByRecipient(
  deps: Pick<Deps, "db">,
  phones: ReadonlyArray<string | null>,
  emails: ReadonlyArray<string | null>,
  users: ReadonlyArray<string | null> = [],
): Promise<(phone: string | null, email: string | null, user?: string | null) => ContactRef | null> {
  const uniq = (xs: ReadonlyArray<string | null>) => [...new Set(xs.filter((x): x is string => Boolean(x)))];
  const ps = uniq(phones);
  const es = uniq(emails);
  const us = uniq(users);
  const who: SQL[] = [];
  if (ps.length) who.push(inArray(contacts.phone, ps));
  if (es.length) who.push(inArray(contacts.email, es));
  if (us.length) who.push(inArray(contacts.entraOid, us));
  const rows = who.length
    ? await deps.db
        .select({ id: contacts.id, name: contacts.name, phone: contacts.phone, email: contacts.email, entraOid: contacts.entraOid })
        .from(contacts)
        .where(or(...who))
    : [];
  const byPhone = new Map<string, ContactRef>();
  const byEmail = new Map<string, ContactRef>();
  const byUser = new Map<string, ContactRef>();
  for (const r of rows ?? []) {
    if (r.phone) byPhone.set(r.phone, { id: r.id, name: r.name });
    if (r.email) byEmail.set(r.email, { id: r.id, name: r.name });
    if (r.entraOid) byUser.set(r.entraOid, { id: r.id, name: r.name });
  }
  return (phone, email, user) =>
    (user ? byUser.get(user) : undefined) ?? (email ? byEmail.get(email) : undefined) ?? (phone ? byPhone.get(phone) : undefined) ?? null;
}

/**
 * What the missing-receipt fallback timer does for a WhatsApp delivery.
 * - none: already handed over, or delivered/read.
 * - skip_confirmed: WhatsApp accepted it ("sent") and an admin marked the number WhatsApp confirmed, so no SMS.
 * - fallback: send the SMS (anything else, including a failed WhatsApp send to a confirmed number).
 */
export function missingReceiptDecision(d: { status: DeliveryStatus; supersededBy: string | null }, whatsappConfirmed: boolean) {
  if (d.supersededBy || d.status === "delivered" || d.status === "read") return "none" as const;
  if (d.status === "sent" && whatsappConfirmed) return "skip_confirmed" as const;
  return "fallback" as const;
}
