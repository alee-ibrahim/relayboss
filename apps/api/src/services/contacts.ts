import { normalizePhone, type DeliveryStatus } from "@relayboss/shared";
import { and, desc, eq, like, type SQL } from "drizzle-orm";
import { whatsappContacts } from "../db/schema";
import type { Deps } from "../deps";
import { ApiError } from "../lib/errors";

/**
 * WhatsApp contacts: the cached "is this number on WhatsApp" lookups, and the "WhatsApp confirmed" flag an admin
 * ticks by hand for a number that gets WhatsApp messages but whose phone never sends delivery receipts.
 * Logic shared by the admin API and the MCP endpoint. Nothing here ever sets the flag on its own.
 */

type ContactRow = typeof whatsappContacts.$inferSelect;

export function contactView(r: ContactRow) {
  return {
    phone: r.phone,
    on_whatsapp: r.onWhatsapp,
    provider: r.provider,
    checked_at: r.checkedAt.toISOString(),
    whatsapp_confirmed: r.whatsappConfirmed,
    whatsapp_confirmed_by: r.whatsappConfirmedBy,
    whatsapp_confirmed_at: r.whatsappConfirmedAt?.toISOString() ?? null,
  };
}
export type ContactView = ReturnType<typeof contactView>;

export interface ContactFilter {
  /** Digits anywhere in the number. */
  q?: string;
  whatsapp_confirmed?: boolean;
  on_whatsapp?: boolean;
  limit?: number;
}

export async function listContacts(deps: Pick<Deps, "db">, f: ContactFilter = {}): Promise<{ items: ContactView[] }> {
  const conds: SQL[] = [];
  const digits = f.q?.replace(/\D/g, "");
  if (digits) conds.push(like(whatsappContacts.phone, `%${digits}%`));
  if (f.whatsapp_confirmed !== undefined) conds.push(eq(whatsappContacts.whatsappConfirmed, f.whatsapp_confirmed));
  if (f.on_whatsapp !== undefined) conds.push(eq(whatsappContacts.onWhatsapp, f.on_whatsapp));
  const rows = await deps.db
    .select()
    .from(whatsappContacts)
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(whatsappContacts.whatsappConfirmed), desc(whatsappContacts.checkedAt))
    .limit(Math.min(f.limit ?? 200, 500));
  return { items: rows.map(contactView) };
}

/**
 * Tick or untick "WhatsApp confirmed" on a known contact (one RelayBoss has looked up, i.e. sent to on auto
 * routing). Takes effect at once, also for WhatsApp messages already waiting for their missing-receipt fallback.
 */
export async function setWhatsappConfirmed(
  deps: Pick<Deps, "db" | "config">,
  phone: string,
  confirmed: boolean,
  by: string,
): Promise<ContactView> {
  const normalized =
    normalizePhone(phone, { defaultCountryCode: deps.config.DEFAULT_COUNTRY_CODE, localLength: deps.config.LOCAL_NUMBER_LENGTH }) ?? phone;
  const [row] = await deps.db
    .update(whatsappContacts)
    .set({ whatsappConfirmed: confirmed, whatsappConfirmedBy: by, whatsappConfirmedAt: new Date() })
    .where(eq(whatsappContacts.phone, normalized))
    .returning();
  if (!row) {
    throw new ApiError(404, "not_found", "unknown contact: RelayBoss lists a number once it has sent to it with auto routing");
  }
  return contactView(row);
}

export async function isWhatsappConfirmed(deps: Pick<Deps, "db">, phone: string): Promise<boolean> {
  const [row] = await deps.db
    .select({ confirmed: whatsappContacts.whatsappConfirmed })
    .from(whatsappContacts)
    .where(eq(whatsappContacts.phone, phone));
  return row?.confirmed ?? false;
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
