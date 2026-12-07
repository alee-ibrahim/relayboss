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

const ALERT_EVERY_MS = 60 * 60 * 1000;
const lastSent = new Map<string, number>();

/** Forget the alert throttle (tests). */
export function resetAlerts() {
  lastSent.clear();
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
  if (config.ALERT_WEBHOOK_URL) {
    try {
      await fetchFn(config.ALERT_WEBHOOK_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(alert),
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
    } catch (err) {
      console.warn(`alert webhook failed: ${(err as Error).message}`);
    }
  }
  return true;
}
