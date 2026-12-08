/**
 * Normalized delivery errors. Every provider failure (HTTP error on send, failed status from a webhook or a
 * poll) is mapped onto one of these codes so calling apps never have to read provider-specific bodies.
 * The raw provider code and message are kept next to the normalized code for debugging.
 * Documented in docs/errors.md (section "Delivery errors").
 */
export const DELIVERY_ERROR_CODES = [
  "recipient_invalid",
  "recipient_not_on_whatsapp",
  "recipient_opted_out",
  "recipient_unreachable",
  "recipient_suppressed",
  "recipient_bounced",
  "whatsapp_template_required",
  "whatsapp_template_invalid",
  "outside_service_window",
  "provider_auth_failed",
  "provider_balance_low",
  "provider_rate_limited",
  "provider_account_restricted",
  "provider_not_configured",
  "sender_not_approved",
  "template_not_approved",
  "template_params_invalid",
  "content_rejected",
  "attachment_too_large",
  "attachment_rejected",
  "provider_bad_request",
  "provider_unavailable",
  "delivery_failed",
  "template_missing",
  "unknown_provider_error",
] as const;
export type DeliveryErrorCode = (typeof DELIVERY_ERROR_CODES)[number];

export interface DeliveryErrorInfo {
  /** Worth retrying the same provider later (with backoff). */
  retryable: boolean;
  /** Something an operator must fix (credentials, balance, account): RelayBoss raises an admin alert. */
  alert: boolean;
  /** Plain-language default reason. */
  reason: string;
}

export const DELIVERY_ERRORS: Record<DeliveryErrorCode, DeliveryErrorInfo> = {
  recipient_invalid: { retryable: false, alert: false, reason: "The recipient's number or address is not valid." },
  recipient_not_on_whatsapp: { retryable: false, alert: false, reason: "The number is not on WhatsApp." },
  recipient_opted_out: { retryable: false, alert: false, reason: "The recipient opted out of or blocked these messages." },
  recipient_unreachable: {
    retryable: false,
    alert: false,
    reason: "The provider would not deliver to this recipient right now (e.g. WhatsApp engagement limits).",
  },
  recipient_suppressed: { retryable: false, alert: false, reason: "The address is on the provider's suppression list." },
  recipient_bounced: { retryable: false, alert: false, reason: "The email bounced permanently." },
  whatsapp_template_required: {
    retryable: false,
    alert: false,
    reason:
      "WhatsApp needs an approved template: the recipient has not replied in the last 24 hours, so free-form text is not allowed.",
  },
  whatsapp_template_invalid: {
    retryable: false,
    alert: false,
    reason: "WhatsApp rejected the template the app sent (unknown, not approved, paused, wrong language or parameters).",
  },
  /** Legacy: recorded before whatsapp_template_required replaced it. */
  outside_service_window: {
    retryable: false,
    alert: false,
    reason: "WhatsApp only allows approved templates more than 24 hours after the recipient's last reply.",
  },
  provider_auth_failed: { retryable: false, alert: true, reason: "The provider rejected RelayBoss's credentials or permissions." },
  provider_balance_low: { retryable: false, alert: true, reason: "The provider account has no balance left." },
  provider_rate_limited: { retryable: true, alert: false, reason: "The provider is rate limiting; RelayBoss retries later." },
  provider_account_restricted: { retryable: false, alert: true, reason: "The provider account is restricted or suspended." },
  provider_not_configured: {
    retryable: false,
    alert: true,
    reason: "The channel is not set up with the provider (number not registered, domain not configured).",
  },
  sender_not_approved: { retryable: false, alert: true, reason: "The sender ID, number or address is not approved." },
  /** Legacy: recorded before whatsapp_template_invalid replaced it. */
  template_not_approved: { retryable: false, alert: true, reason: "The WhatsApp template is missing, paused or not approved." },
  /** Legacy: recorded before whatsapp_template_invalid replaced it. */
  template_params_invalid: { retryable: false, alert: false, reason: "The template parameters do not match the approved template." },
  content_rejected: { retryable: false, alert: false, reason: "The provider rejected the message content." },
  attachment_too_large: { retryable: false, alert: false, reason: "The attachments are larger than the provider accepts." },
  attachment_rejected: { retryable: false, alert: false, reason: "The provider rejected an attachment (type not supported)." },
  provider_bad_request: { retryable: false, alert: false, reason: "The provider rejected the request as malformed." },
  provider_unavailable: { retryable: true, alert: false, reason: "The provider is unreachable or failing; RelayBoss retries later." },
  delivery_failed: { retryable: false, alert: false, reason: "The provider or operator could not deliver the message." },
  template_missing: {
    retryable: false,
    alert: false,
    reason: "The template's version for this channel and language was removed after the message was accepted.",
  },
  unknown_provider_error: { retryable: false, alert: false, reason: "The provider returned an error RelayBoss does not recognise." },
};

/** A provider failure in RelayBoss terms. */
export interface DeliveryError {
  code: DeliveryErrorCode;
  retryable: boolean;
  /** Plain-language reason, specific to this failure where the provider said something useful. */
  reason: string;
  /** The provider's own error code, when it has one. */
  provider_code?: string | number | null;
  /** The provider's own message, verbatim. */
  provider_message?: string | null;
}

export function deliveryError(
  code: DeliveryErrorCode,
  extra: { reason?: string; provider_code?: string | number | null; provider_message?: string | null; retryable?: boolean } = {},
): DeliveryError {
  const info = DELIVERY_ERRORS[code];
  return {
    code,
    retryable: extra.retryable ?? info.retryable,
    reason: extra.reason ?? info.reason,
    provider_code: extra.provider_code ?? null,
    provider_message: extra.provider_message ?? null,
  };
}

export function isDeliveryErrorCode(v: unknown): v is DeliveryErrorCode {
  return typeof v === "string" && (DELIVERY_ERROR_CODES as readonly string[]).includes(v);
}

/** Fallback classification from the HTTP status alone, used when a provider body says nothing more useful. */
export function classifyHttpStatus(status: number | undefined): DeliveryErrorCode {
  if (status === undefined) return "provider_unavailable";
  if (status === 401 || status === 403) return "provider_auth_failed";
  if (status === 408 || status >= 500) return "provider_unavailable";
  if (status === 429) return "provider_rate_limited";
  if (status === 413) return "attachment_too_large";
  if (status === 400 || status === 404 || status === 422) return "provider_bad_request";
  return "unknown_provider_error";
}
