import * as Sentry from "@sentry/node";
import type { DeliveryError } from "@relayboss/providers";
import type { Config } from "../config";

export interface ProviderAlert {
  type: "provider.error";
  provider: string;
  channel: string;
  code: DeliveryError["code"];
  reason: string;
  provider_code: string | number | null;
  provider_message: string | null;
  at: string;
}

/** A WhatsApp instance went down (sent once per incident) or came back (sent once when it does). */
export interface ConnectionAlert {
  type: "whatsapp.disconnected" | "whatsapp.reconnected";
  provider: string;
  instance: string;
  /** State that triggered the alert: close (disconnected) or open (reconnected). */
  state: string;
  /** Why it closed, e.g. "logged_out" (disconnected only). */
  reason: string | null;
  status_reason: number | null;
  /** Start of the incident. */
  down_since: string;
  /** Reconnected only: how long it was down. */
  down_for_seconds: number | null;
  at: string;
}

const ALERT_EVERY_MS = 60 * 60 * 1000;
const lastSent = new Map<string, number>();

/** Forget the alert throttle (tests). */
export function resetAlerts() {
  lastSent.clear();
}

/** POST an alert to ALERT_WEBHOOK_URL, if set. Never throws. */
async function postAlert(config: Pick<Config, "ALERT_WEBHOOK_URL">, body: object, fetchFn: typeof fetch) {
  if (!config.ALERT_WEBHOOK_URL) return;
  try {
    await fetchFn(config.ALERT_WEBHOOK_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    console.warn(`alert webhook failed: ${(err as Error).message}`);
  }
}

/**
 * Tell operators about a provider problem only they can fix (balance, credentials, account, sender setup).
 * Logged, reported to error tracking and POSTed to ALERT_WEBHOOK_URL; at most once an hour per provider + code
 * per process. Never throws.
 */
export async function alertOperators(
  config: Pick<Config, "ALERT_WEBHOOK_URL">,
  input: { provider: string; channel: string; error: DeliveryError },
  fetchFn: typeof fetch = fetch,
  now = Date.now(),
): Promise<boolean> {
  const key = `${input.provider}:${input.error.code}`;
  const last = lastSent.get(key);
  if (last !== undefined && now - last < ALERT_EVERY_MS) return false;
  lastSent.set(key, now);

  const alert: ProviderAlert = {
    type: "provider.error",
    provider: input.provider,
    channel: input.channel,
    code: input.error.code,
    reason: input.error.reason,
    provider_code: input.error.provider_code ?? null,
    provider_message: input.error.provider_message ?? null,
    at: new Date(now).toISOString(),
  };
  console.error(`ALERT ${input.provider} ${input.error.code}: ${input.error.reason} (${input.error.provider_message ?? "no detail"})`);
  Sentry.captureMessage(`${input.provider}: ${input.error.code}`, {
    level: "error",
    tags: { provider: input.provider, code: input.error.code },
    extra: { ...alert },
  });
  await postAlert(config, alert, fetchFn);
  return true;
}

/**
 * Tell operators a WhatsApp instance disconnected or reconnected. Not throttled: the caller sends it once per
 * incident (see services/whatsapp-connection.ts). Logged, disconnections reported to error tracking, and POSTed to
 * ALERT_WEBHOOK_URL. Never throws.
 */
export async function alertConnection(
  config: Pick<Config, "ALERT_WEBHOOK_URL">,
  alert: ConnectionAlert,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  if (alert.type === "whatsapp.disconnected") {
    console.error(`ALERT ${alert.provider} instance ${alert.instance} disconnected (${alert.reason ?? alert.state}) since ${alert.down_since}`);
    Sentry.captureMessage(`${alert.provider}: whatsapp instance disconnected`, {
      level: "error",
      tags: { provider: alert.provider, instance: alert.instance, reason: alert.reason ?? "unknown" },
      extra: { ...alert },
    });
  } else {
    console.info(`${alert.provider} instance ${alert.instance} reconnected after ${alert.down_for_seconds ?? "?"}s`);
  }
  await postAlert(config, alert, fetchFn);
}

/** An app's status webhook has been failing for over an hour (sent once per incident). */
export interface WebhookFailingAlert {
  type: "app.webhook_failing";
  app_id: string;
  url: string;
  failing_since: string;
  last_error: string;
  at: string;
}

/**
 * Tell operators an app's status webhook keeps failing. The app's own problem, so a warning in error tracking,
 * not an error. The caller sends it once per incident (see jobs/notify.ts). Never throws.
 */
export async function alertWebhookFailing(
  config: Pick<Config, "ALERT_WEBHOOK_URL">,
  alert: WebhookFailingAlert,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  console.warn(`ALERT app ${alert.app_id} status webhook failing since ${alert.failing_since}: ${alert.last_error}`);
  Sentry.captureMessage(`app webhook failing: ${alert.app_id}`, {
    level: "warning",
    tags: { app: alert.app_id, kind: "app_webhook" },
    extra: { ...alert },
  });
  await postAlert(config, alert, fetchFn);
}
