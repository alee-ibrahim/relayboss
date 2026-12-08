import type { Breadcrumb, Event } from "@sentry/node";

/**
 * Error-report scrubbing for the optional Sentry-compatible error tracking (Sentry, GlitchTip, ...).
 * Notifications carry personal data (phone numbers, e-mail addresses, message text), so reports never contain
 * request bodies, cookies, credentials or user identity, and every string is passed through redact().
 */

const PATTERNS: [RegExp, string][] = [
  // Bearer tokens, RelayBoss keys (rb_..., rba_...), JWTs
  [/\bBearer\s+[\w.~+/=-]+/gi, "Bearer [redacted]"],
  [/\brba?_[A-Za-z0-9_-]{8,}/g, "[redacted-key]"],
  [/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, "[redacted-jwt]"],
  // token=... / key=... / secret=... in URLs and messages
  [/\b(token|key|secret|password|signature|sig|apikey|api_key)=([^&\s"']+)/gi, "$1=[redacted]"],
  // e-mail addresses
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[redacted-email]"],
  // phone numbers: international (+ and 7-15 digits, spaces/dashes allowed) and bare 7-digit local numbers
  [/\+\d[\d\s-]{6,17}\d/g, "[redacted-phone]"],
  [/\b\d{7,15}\b/g, "[redacted-number]"],
];

export function redact(value: string): string {
  let out = value;
  for (const [re, repl] of PATTERNS) out = out.replace(re, repl);
  return out;
}

const SENSITIVE_KEY = /authorization|cookie|token|secret|password|api[-_]?key|signature|^to$|^content$|^body$|phone|email/i;

function scrub(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[truncated]";
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((v) => scrub(v, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = SENSITIVE_KEY.test(k) ? "[redacted]" : scrub(v, depth + 1);
    return out;
  }
  return value;
}

export function scrubEvent<T extends Event>(event: T): T {
  if (event.request) {
    delete event.request.data;
    delete event.request.cookies;
    delete event.request.headers;
    if (event.request.query_string) event.request.query_string = "[redacted]";
    if (event.request.url) event.request.url = redact(event.request.url.split("?")[0] ?? "");
  }
  delete event.user;
  if (event.message) event.message = redact(event.message);
  for (const ex of event.exception?.values ?? []) {
    if (ex.value) ex.value = redact(ex.value);
  }
  if (event.extra) event.extra = scrub(event.extra) as T["extra"];
  if (event.breadcrumbs) event.breadcrumbs = event.breadcrumbs.map((b) => scrubBreadcrumb(b));
  return event;
}

export function scrubBreadcrumb(crumb: Breadcrumb): Breadcrumb {
  if (crumb.message) crumb.message = redact(crumb.message);
  if (crumb.data) crumb.data = scrub(crumb.data) as Breadcrumb["data"];
  return crumb;
}
