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
    const body = (await res.json()) as { error?: { message?: string } };
    if (body?.error?.message) message = body.error.message;
  } catch {
    // not JSON
  }
  throw new RequestError(res.status, message);
}

export type MessageList = InferResponseType<typeof api.messages.$get, 200>;
export type MessageItem = MessageList["items"][number];
export type MessageDetail = InferResponseType<(typeof api.messages)[":id"]["$get"], 200>;
export type TemplateList = InferResponseType<typeof api.templates.$get, 200>;
export type TemplateItem = TemplateList["items"][number];
export type AppList = InferResponseType<typeof api.apps.$get, 200>;
export type AppItem = AppList["items"][number];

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
