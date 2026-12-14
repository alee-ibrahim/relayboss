import type { z } from "zod";

/** The published error catalogue (docs/errors.md rendered on GitHub Pages). */
export const DEFAULT_ERROR_DOCS_URL = "https://alee-ibrahim.github.io/relayboss/errors.html";

/**
 * Where the error catalogue lives; every problem `type` links to its section (`<url>#<code>`).
 * Set ERROR_DOCS_URL to point at your own copy (e.g. an internal docs site or a fork's Pages).
 */
export const ERROR_DOCS_URL = (process.env.ERROR_DOCS_URL?.trim() || DEFAULT_ERROR_DOCS_URL).replace(/#.*$/, "");

export type ApiErrorStatus = 400 | 401 | 403 | 404 | 409 | 410 | 413 | 415 | 422 | 429 | 500 | 502 | 503;

interface ErrorEntry {
  status: ApiErrorStatus;
  title: string;
  /** What the caller should do about it. */
  hint: string;
}

/**
 * Every error code the HTTP API can return, with its status, a short title and a hint.
 * Keep docs/errors.md in sync (a test checks that every code is documented there).
 */
export const API_ERRORS = {
  validation_failed: {
    status: 400,
    title: "Request validation failed",
    hint: "Fix the fields listed in `errors` and send the request again.",
  },
  malformed_json: { status: 400, title: "Malformed JSON", hint: "Send a valid JSON body with Content-Type: application/json." },
  invalid_request: { status: 400, title: "Invalid request", hint: "Check the request against the API reference at /docs." },
  invalid_cursor: { status: 400, title: "Invalid cursor", hint: "Pass next_cursor from the previous page unchanged, or drop it." },
  invalid_range: { status: 400, title: "Invalid time range", hint: "Give from/to as ISO 8601 timestamps with from before to." },
  invalid_tz: { status: 400, title: "Unknown time zone", hint: "Use an IANA time zone name such as Asia/Karachi." },
  empty_file: { status: 400, title: "Empty file", hint: "Upload a file with content." },

  unauthorized: {
    status: 401,
    title: "Not authenticated",
    hint: "Send `Authorization: Bearer <API key>` with a key that is active and belongs to an enabled app.",
  },

  insufficient_scope: { status: 403, title: "Missing scope", hint: "Use a key that has the scope named in `detail`, or ask an admin to add it." },
  forbidden: { status: 403, title: "Forbidden", hint: "This action needs a different role or a signed-in administrator." },
  channel_not_allowed: {
    status: 403,
    title: "Channel not allowed for this API key",
    hint: 'Drop the channel from `channels`, use "auto", or use a key that may send on it.',
  },
  sender_not_allowed: {
    status: 403,
    title: "Sender not allowed for this app",
    hint: "Use one of the app's senders (Apps & keys in the admin UI), or leave `from` out to use the default.",
  },

  not_found: { status: 404, title: "Not found", hint: "Check the id and that it belongs to your app." },

  idempotency_conflict: {
    status: 409,
    title: "Idempotency-Key reused with a different request",
    hint: "Send the original body again to get the original message, or use a new Idempotency-Key for a new message.",
  },
  exists: { status: 409, title: "Already exists", hint: "Pick another id or update the existing resource." },
  contact_exists: {
    status: 409,
    title: "Contact already exists",
    hint: "Another contact has this phone number or email address (contact_id); edit that contact instead.",
  },
  has_messages: { status: 409, title: "App has messages", hint: "Disable the app instead; its message history is kept." },
  revoked: { status: 409, title: "Revoked", hint: "Revoked keys cannot be changed; create a new key." },
  opt_out_locked: {
    status: 409,
    title: "Opt-out not allowed",
    hint: "An admin locked this channel for the app (e.g. one-time codes); recipients cannot opt out of it.",
  },
  push_not_configured: {
    status: 409,
    title: "Push not configured",
    hint: "The operator must set PUSH_PROVIDER=webpush and the VAPID_* keys before devices can be registered.",
  },
  gone: { status: 410, title: "Gone", hint: "The resource expired and was removed; it cannot be restored." },

  payload_too_large: {
    status: 413,
    title: "Payload too large",
    hint: "Send a smaller body or file (see ATTACHMENT_MAX_BYTES for attachments; JSON bodies are capped at 1 MiB).",
  },
  unsupported_media_type: {
    status: 415,
    title: "Unsupported content type",
    hint: "Send Content-Type: application/json (or multipart/form-data for file uploads).",
  },

  invalid_phone: {
    status: 422,
    title: "Invalid phone number",
    hint: "Give the number in international format (+1 202 555 0101) or as a local number of the configured length.",
  },
  no_recipient: { status: 422, title: "No recipient", hint: "Give to.phone, to.email or to.user." },
  unknown_user: {
    status: 422,
    title: "Unknown user",
    hint: "Add the person's Entra object id to their contact (or register a push device for them), or send to.phone / to.email instead.",
  },
  sms_too_long: {
    status: 422,
    title: "SMS too long",
    hint: "Shorten content.sms (or content.text), or ask the operator to raise SMS_MAX_SEGMENTS.",
  },
  invalid_content: {
    status: 422,
    title: "Content cannot be sent",
    hint: "Email needs content.subject; fix the fields listed in `errors`.",
  },
  link_not_allowed: {
    status: 422,
    title: "Link not allowed",
    hint: "Use a link on the app's link origin (set by an admin on the app), or leave `link` out.",
  },
  unknown_attachment: {
    status: 422,
    title: "Unknown attachment",
    hint: "Upload the file with POST /v1/attachments first and pass the returned id; attachments expire after the retention period.",
  },
  unknown_app: { status: 422, title: "Unknown app", hint: "Create the app first." },
  app_disabled: { status: 422, title: "App disabled", hint: "Enable the app in the admin UI." },
  invalid_sender: { status: 422, title: "Invalid sender", hint: "Check the sender value's format for its channel." },
  unknown_sender: { status: 422, title: "Unknown sender", hint: "Add the sender to the app first." },
  not_editable: { status: 422, title: "Not editable", hint: "Remove the sender and add another." },
  no_webhook: { status: 422, title: "No webhook URL", hint: "Set the app's status webhook URL first." },
  domain_not_allowed: { status: 422, title: "Email domain not allowed", hint: "Use a domain listed in EMAIL_ALLOWED_DOMAINS." },
  invalid_value: { status: 422, title: "Invalid value", hint: "Check the value named in `detail`." },
  too_long: { status: 422, title: "Too long", hint: "Choose a shorter duration." },

  rate_limited: {
    status: 429,
    title: "Rate limit exceeded",
    hint: "Wait for the number of seconds in the Retry-After header, then retry. RateLimit-* headers show your budget.",
  },

  internal_error: {
    status: 500,
    title: "Internal error",
    hint: "Retry later. If it keeps happening, report the request_id to the RelayBoss operator.",
  },
  fetch_failed: {
    status: 502,
    title: "Could not fetch the URL",
    hint: "Check that the URL is reachable, its host is allowed, and it returns the file directly.",
  },
  service_unavailable: { status: 503, title: "Service unavailable", hint: "Retry after the number of seconds in Retry-After." },
  oidc_unavailable: { status: 503, title: "Sign-in provider unavailable", hint: "Retry shortly; the OIDC issuer did not answer." },
} as const satisfies Record<string, ErrorEntry>;

export type ApiErrorCode = keyof typeof API_ERRORS;

export function errorTypeUrl(code: string): string {
  return `${ERROR_DOCS_URL}#${code}`;
}

/** One field problem in a validation error. */
export interface FieldError {
  /** Dotted path into the request, e.g. "body.to.phone" or "header.idempotency-key". */
  field: string;
  /** Stable issue code (required, invalid_type, too_small, too_big, invalid_format, invalid_value, custom). */
  code: string;
  message: string;
}

/** RFC 9457 problem details, plus RelayBoss's stable `code`, `hint` and `request_id`. */
export interface Problem {
  type: string;
  title: string;
  status: number;
  code: string;
  detail: string;
  hint: string;
  request_id: string | null;
  errors?: FieldError[];
  [extension: string]: unknown;
}

export class ApiError extends Error {
  readonly title: string;
  readonly hint: string;

  /**
   * @param extra extension members added to the problem body (e.g. `{ missing: [...] }`, `{ errors: [...] }`).
   * @param headers response headers (e.g. Retry-After).
   */
  constructor(
    readonly status: ApiErrorStatus,
    readonly code: ApiErrorCode,
    message: string,
    readonly extra?: Record<string, unknown>,
    readonly headers?: Record<string, string>,
  ) {
    super(message);
    this.name = "ApiError";
    const entry: ErrorEntry = API_ERRORS[code];
    this.title = entry.title;
    this.hint = entry.hint;
  }

  toProblem(requestId: string | null = null): Problem {
    return {
      type: errorTypeUrl(this.code),
      title: this.title,
      status: this.status,
      code: this.code,
      detail: this.message,
      hint: this.hint,
      request_id: requestId,
      ...this.extra,
    };
  }

  toJSON() {
    return this.toProblem();
  }
}

export function problem(code: ApiErrorCode, detail: string, extra?: Record<string, unknown>): ApiError {
  return new ApiError(API_ERRORS[code].status, code, detail, extra);
}

export const PROBLEM_CONTENT_TYPE = "application/problem+json";

/** Serialize a problem as `application/problem+json`. */
export function problemResponse(err: ApiError, requestId: string | null, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(err.toProblem(requestId)), {
    status: err.status,
    headers: { "content-type": PROBLEM_CONTENT_TYPE, ...headers, ...err.headers },
  });
}

const TYPE_NAMES: Record<string, string> = {
  string: "a string",
  number: "a number",
  int: "an integer",
  boolean: "true or false",
  object: "an object",
  array: "a list",
  null: "null",
};

const FORMAT_NAMES: Record<string, string> = {
  email: "a valid email address",
  uuid: "a UUID",
  url: "a URL",
  datetime: "an ISO 8601 date-time",
};

function sizeMessage(issue: { origin?: string; minimum?: unknown; maximum?: unknown }, kind: "min" | "max"): string {
  const n = Number(kind === "min" ? issue.minimum : issue.maximum);
  const word = kind === "min" ? "at least" : "at most";
  switch (issue.origin) {
    case "string":
      return `Must be ${word} ${n} character${n === 1 ? "" : "s"} long.`;
    case "array":
    case "set":
      return `Must have ${word} ${n} item${n === 1 ? "" : "s"}.`;
    case "file":
      return `Must be ${word} ${n} bytes.`;
    default:
      return `Must be ${kind === "min" ? "at least" : "at most"} ${n}.`;
  }
}

/** Turn one Zod issue into a short, friendly sentence. */
export function friendlyIssue(issue: z.core.$ZodIssue): { code: string; message: string } {
  switch (issue.code) {
    case "invalid_type": {
      if (/received undefined/.test(issue.message)) return { code: "required", message: "Required." };
      return { code: "invalid_type", message: `Must be ${TYPE_NAMES[issue.expected] ?? issue.expected}.` };
    }
    case "too_small":
      return { code: "too_small", message: sizeMessage(issue, "min") };
    case "too_big":
      return { code: "too_big", message: sizeMessage(issue, "max") };
    case "invalid_format": {
      if (issue.format === "regex" && !issue.message.startsWith("Invalid string")) return { code: "invalid_format", message: issue.message };
      const name = FORMAT_NAMES[issue.format];
      return { code: "invalid_format", message: name ? `Must be ${name}.` : `Not a valid ${issue.format}.` };
    }
    case "invalid_value":
      return {
        code: "invalid_value",
        message: `Must be one of: ${issue.values.map((v) => (typeof v === "string" ? `"${v}"` : String(v))).join(", ")}.`,
      };
    case "unrecognized_keys":
      return { code: "unknown_field", message: `Unknown field${issue.keys.length === 1 ? "" : "s"}: ${issue.keys.join(", ")}.` };
    case "invalid_union":
      return { code: "invalid_value", message: issue.message.startsWith("Invalid input") ? "Not an accepted value." : issue.message };
    default:
      return { code: issue.code, message: issue.message };
  }
}

/** Zod error -> field list. `target` prefixes the path (body, query, param, header). */
export function fieldErrors(error: z.ZodError, target?: string): FieldError[] {
  return error.issues.map((issue) => {
    const path = issue.path.map(String);
    const field = [target, ...path].filter(Boolean).join(".") || (target ?? "body");
    return { field, ...friendlyIssue(issue) };
  });
}

/** 400 validation_failed with one entry per field. */
export function validationError(error: z.ZodError, target?: string): ApiError {
  const errors = fieldErrors(error, target);
  const n = errors.length;
  const detail =
    n === 1 ? `${errors[0]!.field}: ${errors[0]!.message}` : `${n} fields are invalid: ${errors.map((e) => e.field).join(", ")}.`;
  return new ApiError(400, "validation_failed", detail, { errors });
}
