import type { AdminRoutes } from "@relayboss/api/admin-routes";
import { hc, type InferResponseType } from "hono/client";

let accessToken: string | null = null;

export function setAccessToken(token: string | null) {
  accessToken = token;
}

/** Typed RPC client for the admin API (types come straight from the API's Hono routes). */
export const api = hc<AdminRoutes>("/admin/api", {
  headers: (): Record<string, string> => (accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
});

export class RequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

type JsonResponse = { ok: boolean; status: number; json(): Promise<unknown> };
/** Body type of the non-error members of a hono/client response union (validator 400s are dropped). */
type SuccessBody<R extends JsonResponse> = Awaited<ReturnType<Exclude<R, { ok: false }>["json"]>>;

/** Unwrap a hono/client response: JSON on success, RequestError otherwise. */
export async function unwrap<R extends JsonResponse>(res: R): Promise<SuccessBody<R>> {
  if (res.ok) return (await res.json()) as SuccessBody<R>;
  let message = `HTTP ${res.status}`;
  try {
    // Errors are RFC 9457 problem details: { code, title, detail, hint, errors? }.
    const body = (await res.json()) as { detail?: string; title?: string; errors?: Array<{ field: string; message: string }> };
    const fields = body?.errors?.map((e) => `${e.field}: ${e.message}`).join("; ");
    if (fields) message = fields;
    else if (body?.detail || body?.title) message = body.detail ?? body.title!;
  } catch {
    // not JSON
  }
  throw new RequestError(res.status, message);
}

export type MessageList = InferResponseType<typeof api.messages.$get, 200>;
export type MessageItem = MessageList["items"][number];
export type MessageDetail = InferResponseType<(typeof api.messages)[":id"]["$get"], 200>;
export type DeliveryDetail = MessageDetail["deliveries"][number];
export type Volume = InferResponseType<typeof api.analytics.volume.$get, 200>;
export type ChannelStats = InferResponseType<typeof api.analytics.channels.$get, 200>;
export type Breakdown = InferResponseType<typeof api.analytics.breakdown.$get, 200>;
export type CostSummary = InferResponseType<typeof api.analytics.cost.$get, 200>;
export type CostRatesView = InferResponseType<(typeof api.settings)["cost-rates"]["$get"], 200>;
export type CostRates = CostRatesView["rates"];

/** Download the monthly cost-per-app CSV (YYYY-MM, in the browser's time zone). */
export async function downloadCostCsv(month: string, tz: string) {
  const res = await api.analytics.cost["export.csv"].$get({ query: { month, tz } });
  if (!res.ok) await unwrap(res);
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement("a");
  a.href = url;
  a.download = `relayboss-cost-${month}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Download an attachment of a logged message with the admin's credentials. */
export async function downloadAttachment(messageId: string, attachment: { id: string; filename: string }) {
  const res = await api.messages[":id"].attachments[":attachmentId"].$get({ param: { id: messageId, attachmentId: attachment.id } });
  if (!res.ok) await unwrap(res);
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement("a");
  a.href = url;
  a.download = attachment.filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
export type AppList = InferResponseType<typeof api.apps.$get, 200>;
export type AppItem = AppList["items"][number];
export type Contact = InferResponseType<typeof api.contacts.$get, 200>["items"][number];
export type ContactDetail = InferResponseType<(typeof api.contacts)[":id"]["$get"], 200>;
export type PushDevice = InferResponseType<(typeof api.contacts)[":id"]["devices"]["$get"], 200>["items"][number];
export type InboxPage = InferResponseType<(typeof api.contacts)[":id"]["inbox"]["$get"], 200>;
export type InboxItem = InboxPage["items"][number];

/** An Entra object id: a GUID. */
export const ENTRA_OID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What to call a contact: its name, else its number or address (old unnamed entries). */
export function contactLabel(c: { name: string | null; phone?: string | null; email?: string | null }): string {
  return c.name ?? c.phone ?? c.email ?? "Unnamed";
}

export interface PublicConfig {
  authDisabled: boolean;
  issuer: string | null;
  clientId: string | null;
  scopes: string;
}

export async function loadPublicConfig(): Promise<PublicConfig> {
  const res = await fetch("/admin/config");
  if (!res.ok) throw new Error(`cannot load /admin/config (HTTP ${res.status})`);
  return res.json() as Promise<PublicConfig>;
}
