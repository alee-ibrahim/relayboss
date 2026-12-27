import { base64UrlBytes, deliveryError, ProviderError, type DeliveryError, type PushUrgency } from "@relayboss/providers";
import { pushText, type MessageContent } from "@relayboss/shared";
import { and, asc, count, desc, eq, inArray, notInArray } from "drizzle-orm";
import { apps, pushDevices } from "../db/schema";
import type { Deps } from "../deps";
import { ApiError } from "../lib/errors";
import { normaliseEntraOid } from "./contacts";

/**
 * Push devices (browser push subscriptions) by person, and the push fan-out of a delivery. Devices are registered by
 * the app that owns the service worker, server to server (POST /v1/devices); people never call RelayBoss.
 */

export type PushDeviceRow = typeof pushDevices.$inferSelect;

/** Devices a person may have; registering one more removes the least recently seen. */
export const MAX_DEVICES_PER_USER = 20;

export function deviceView(r: PushDeviceRow) {
  return {
    id: r.id,
    user: r.userOid,
    app: r.appId,
    label: r.label,
    user_agent: r.userAgent,
    /** Host of the push service only: the full endpoint is a secret capability URL and is never returned. */
    push_service: hostOf(r.endpoint),
    created_at: r.createdAt.toISOString(),
    last_seen_at: r.lastSeenAt.toISOString(),
    last_pushed_at: r.lastPushedAt?.toISOString() ?? null,
  };
}
export type DeviceView = ReturnType<typeof deviceView>;

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

function invalid(field: string, code: string, message: string): never {
  throw new ApiError(422, "invalid_value", message, { errors: [{ field: `body.${field}`, code, message }] });
}

/** Does `host` match one of the allowed patterns ("host", "*.domain" for subdomains, "*" for any)? */
export function hostAllowed(host: string, allowed: string): boolean {
  const h = host.toLowerCase();
  return allowed
    .split(",")
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean)
    .some((p) => p === "*" || p === h || (p.startsWith("*.") && h.endsWith(p.slice(1))));
}

/** 422 unless the endpoint is an https URL on an allowed push service host. */
export function checkEndpoint(deps: Pick<Deps, "config">, endpoint: string): string {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    invalid("endpoint", "invalid_endpoint", "Not a URL.");
  }
  if (url.protocol !== "https:") invalid("endpoint", "invalid_endpoint", "A push endpoint must be an https URL.");
  if (!hostAllowed(url.hostname, deps.config.PUSH_ENDPOINT_ALLOWED_HOSTS)) {
    invalid("endpoint", "endpoint_not_allowed", `Push service ${url.hostname} is not allowed (PUSH_ENDPOINT_ALLOWED_HOSTS).`);
  }
  // Stored exactly as the browser gave it: unregistering by endpoint must match.
  return endpoint;
}

export interface RegisterDeviceInput {
  user: string;
  endpoint: string;
  keys: { p256dh: string; auth: string };
  label?: string | null;
  user_agent?: string | null;
}

/**
 * Register a device for a person, or refresh it: the endpoint is the identity, so a browser that registers again
 * (or is now signed in as someone else) updates its row and moves to that person. `created` is false on a refresh.
 */
export async function registerDevice(
  deps: Pick<Deps, "db" | "config">,
  appId: string,
  input: RegisterDeviceInput,
): Promise<{ device: DeviceView; created: boolean }> {
  const user = normaliseEntraOid(input.user, "user");
  if (!user) invalid("user", "required", "Give the person's Entra object id.");
  const endpoint = checkEndpoint(deps, input.endpoint.trim());
  if (base64UrlBytes(input.keys.p256dh) !== 65) invalid("keys.p256dh", "invalid_key", "Not a base64url P-256 public key (65 bytes).");
  if (base64UrlBytes(input.keys.auth) !== 16) invalid("keys.auth", "invalid_key", "Not a base64url auth secret (16 bytes).");
  const now = new Date();
  const values = {
    userOid: user,
    appId,
    endpoint,
    p256dh: input.keys.p256dh,
    auth: input.keys.auth,
    label: input.label?.trim() || null,
    userAgent: input.user_agent?.trim() || null,
    lastSeenAt: now,
  };
  const [existing] = await deps.db.select({ id: pushDevices.id }).from(pushDevices).where(eq(pushDevices.endpoint, endpoint));
  const [row] = await deps.db
    .insert(pushDevices)
    .values(values)
    .onConflictDoUpdate({ target: pushDevices.endpoint, set: values })
    .returning();
  // Keep the newest MAX_DEVICES_PER_USER devices of the person.
  const keep = deps.db
    .select({ id: pushDevices.id })
    .from(pushDevices)
    .where(eq(pushDevices.userOid, user))
    .orderBy(desc(pushDevices.lastSeenAt))
    .limit(MAX_DEVICES_PER_USER);
  await deps.db.delete(pushDevices).where(and(eq(pushDevices.userOid, user), notInArray(pushDevices.id, keep)));
  return { device: deviceView(row!), created: !existing };
}

/** A person's devices, most recently seen first. */
export async function listDevices(deps: Pick<Deps, "db">, user: string): Promise<DeviceView[]> {
  const oid = normaliseEntraOid(user, "user");
  if (!oid) return [];
  const rows = await deps.db.select().from(pushDevices).where(eq(pushDevices.userOid, oid)).orderBy(desc(pushDevices.lastSeenAt));
  return rows.map(deviceView);
}

/** Remove a device by id (sign-out, "remove this device"). Null when there is none. */
export async function removeDevice(deps: Pick<Deps, "db">, id: string): Promise<DeviceView | null> {
  const [row] = await deps.db.delete(pushDevices).where(eq(pushDevices.id, id)).returning();
  return row ? deviceView(row) : null;
}

/** Remove a device by its push endpoint (what the browser knows). Null when there is none. */
export async function removeDeviceByEndpoint(deps: Pick<Deps, "db">, endpoint: string): Promise<DeviceView | null> {
  const [row] = await deps.db.delete(pushDevices).where(eq(pushDevices.endpoint, endpoint)).returning();
  return row ? deviceView(row) : null;
}

/** How many devices a person has (routing). */
export async function countDevices(deps: Pick<Deps, "db">, user: string): Promise<number> {
  const [row] = await deps.db.select({ n: count() }).from(pushDevices).where(eq(pushDevices.userOid, user));
  return Number(row?.n ?? 0);
}

/** What the service worker receives (JSON, encrypted to the device). */
export interface PushPayload {
  /** Message (notification) id. */
  id: string;
  /** Inbox item of a notification (POST /v1/notifications); null for a plain message. */
  inbox_item: string | null;
  /** Sending app id and display name. */
  app: string;
  app_name: string;
  /** The notification's kind (the app's event name); null for a plain message. */
  kind: string | null;
  /** An approval: someone is waiting for this person. */
  approval: boolean;
  title: string;
  body: string;
  link: string | null;
  tag: string | null;
}

/** The inbox side of a notification, as the push needs it. */
export interface PushInboxFields {
  id: string;
  kind: string;
  approval: boolean;
  /** Only "New item in <app name>" goes to the device; the details stay in the inbox. */
  sensitive: boolean;
}

export function pushPayload(
  message: { id: string; appId: string; content: MessageContent },
  appName: string,
  inbox: PushInboxFields | null = null,
): PushPayload {
  const c = message.content;
  const sensitive = inbox?.sensitive ?? false;
  return {
    id: message.id,
    inbox_item: inbox?.id ?? null,
    app: message.appId,
    app_name: appName,
    kind: inbox?.kind ?? null,
    approval: inbox?.approval ?? false,
    title: sensitive ? appName : c.push?.title?.trim() || c.subject?.trim() || appName,
    body: sensitive ? `New item in ${appName}` : pushText(c),
    link: c.push?.link ?? null,
    tag: c.push?.tag ?? null,
  };
}

/**
 * Whether to hand the push service a collapse key. Google allows a device only 20 collapsible messages in a burst,
 * then one every three minutes, which repeats would use up within minutes. A push that is dropped after a minute or
 * is repeated anyway has no need of one: nothing old is left waiting for the device.
 */
export function collapses(push: { ttl?: number | null; repeat?: unknown } | null | undefined): boolean {
  return !push?.repeat && !(typeof push?.ttl === "number" && push.ttl <= 60);
}

/** Push service collapse key from a tag: base64url of its first bytes, at most 32 characters. */
export function topicFor(tag: string | null): string | undefined {
  if (!tag) return undefined;
  return Buffer.from(tag).toString("base64url").slice(0, 32);
}

export interface DeviceResult {
  device_id: string;
  push_service: string;
  status: "sent" | "gone" | "failed";
  http_status?: number;
  error?: DeliveryError;
}

export type FanOutOutcome =
  /** At least one device accepted it. */
  | { kind: "sent"; providerMessageId: string | null; devices: DeviceResult[] }
  /** Nothing to send to: no devices, or all were gone (and have been removed). */
  | { kind: "no_device"; devices: DeviceResult[] }
  /** Every device failed; `retry` when one failure is worth retrying (then nothing was delivered anywhere). */
  | { kind: "failed"; error: DeliveryError; retry: ProviderError | null; devices: DeviceResult[] };

/**
 * Send one message to every device of a person. Devices the push service reports gone (404/410) are deleted.
 * A message counts as sent when any device accepted it; it is not retried then, so no device gets it twice.
 */
export async function fanOutPush(
  deps: Pick<Deps, "db" | "providers">,
  user: string,
  payload: PushPayload,
  opts: { urgency?: PushUrgency; ttlSeconds?: number; collapse?: boolean } = {},
): Promise<FanOutOutcome> {
  const push = deps.providers.push!;
  const devices = await deps.db.select().from(pushDevices).where(eq(pushDevices.userOid, user)).orderBy(asc(pushDevices.createdAt));
  const results: DeviceResult[] = [];
  const gone: string[] = [];
  const sentIds: string[] = [];
  let firstId: string | null = null;
  let retry: ProviderError | null = null;
  let error: DeliveryError | null = null;
  const json = JSON.stringify(payload);
  for (const d of devices) {
    const base = { device_id: d.id, push_service: hostOf(d.endpoint) };
    try {
      const r = await push.send({
        endpoint: d.endpoint,
        keys: { p256dh: d.p256dh, auth: d.auth },
        payload: json,
        urgency: opts.urgency,
        ttlSeconds: opts.ttlSeconds,
        topic: opts.collapse === false ? undefined : topicFor(payload.tag),
      });
      if (r.status === "gone") {
        gone.push(d.id);
        results.push({ ...base, status: "gone", http_status: r.httpStatus });
      } else {
        sentIds.push(d.id);
        firstId ??= r.providerMessageId;
        results.push({ ...base, status: "sent", http_status: r.httpStatus });
      }
    } catch (err) {
      const e =
        err instanceof ProviderError
          ? err.error
          : deliveryError("unknown_provider_error", { reason: "RelayBoss could not hand the push to the push service.", provider_message: (err as Error).message });
      if (err instanceof ProviderError && err.retryable) retry ??= err;
      error ??= e;
      results.push({ ...base, status: "failed", ...(err instanceof ProviderError && err.status ? { http_status: err.status } : {}), error: e });
    }
  }
  if (gone.length) await deps.db.delete(pushDevices).where(inArray(pushDevices.id, gone));
  if (sentIds.length) {
    await deps.db.update(pushDevices).set({ lastPushedAt: new Date() }).where(inArray(pushDevices.id, sentIds));
    return { kind: "sent", providerMessageId: firstId, devices: results };
  }
  if (!error) return { kind: "no_device", devices: results };
  return { kind: "failed", error, retry, devices: results };
}

/** Display name of an app (push title fallback). */
export async function appName(deps: Pick<Deps, "db">, appId: string): Promise<string> {
  const [row] = await deps.db.select({ name: apps.name }).from(apps).where(eq(apps.id, appId));
  return row?.name ?? appId;
}
