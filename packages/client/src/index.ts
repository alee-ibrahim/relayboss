/**
 * Typed client for the RelayBoss HTTP API (mirrors /openapi.json), plus webhook signature verification.
 * No dependencies: uses the global fetch and Web Crypto (Node 20+, Deno, Bun, browsers, workers).
 */

export type Channel = "whatsapp" | "sms" | "email" | "push";
/** Channels addressed by a phone number or email address (the ones opt-outs apply to). */
export type AddressChannel = "whatsapp" | "sms" | "email";
export type Status =
  | "queued"
  | "sending"
  | "sent"
  | "delivered"
  | "read"
  | "failed"
  | "fallback_scheduled"
  | "skipped"
  | "cancelled";

export type DeliveryErrorCode =
  | "recipient_invalid"
  | "recipient_not_on_whatsapp"
  | "recipient_opted_out"
  | "recipient_unreachable"
  | "recipient_suppressed"
  | "recipient_bounced"
  | "whatsapp_template_required"
  | "whatsapp_template_invalid"
  /** Legacy: deliveries from before whatsapp_template_required. */
  | "outside_service_window"
  | "provider_auth_failed"
  | "provider_balance_low"
  | "provider_rate_limited"
  | "provider_account_restricted"
  | "provider_not_configured"
  | "sender_not_approved"
  /** Legacy: deliveries from before whatsapp_template_invalid. */
  | "template_not_approved"
  | "template_params_invalid"
  | "content_rejected"
  | "attachment_too_large"
  | "attachment_rejected"
  | "provider_bad_request"
  | "provider_unavailable"
  | "delivery_failed"
  | "template_missing"
  | "unknown_provider_error";

/**
 * Header, footer and preheader around a text/Markdown email. RelayBoss adds none of its own; these override the
 * app's default layout (set by an admin) field by field, and `null` removes a field the default sets.
 */
export interface EmailLayout {
  header?: {
    /** Shown at the top, and as the logo's alt text. */
    name?: string;
    /** HTTPS logo, shown instead of the name (at most 160 x 32 px). */
    logoUrl?: string;
    /** Where the name or logo links to. */
    href?: string;
  } | null;
  /** Markdown, small and muted below a hairline. */
  footer?: string | null;
  /** Inbox preview line. Default: the first line of `text`. */
  preheader?: string;
}

/**
 * What to send. `text` is the fallback for every channel and always the plain-text part of an email.
 * Email needs `subject`; its body is `html` as given (sanitized), else `markdown` or `text` in a clean, unbranded
 * layout (right to left with Thaana fonts for Dhivehi): no header or footer unless the app gives one in
 * `email.layout`. Build your own HTML with @relayboss/email.
 */
export interface MessageContent {
  subject?: string;
  text: string;
  html?: string;
  markdown?: string;
  /** SMS text (default: text). */
  sms?: string;
  /** WhatsApp text (default: text); WhatsApp formatting passes through. */
  whatsapp?: string;
  /** Email-only options. `layout: false` sends Markdown as plain HTML and text as a text-only email. */
  email?: { layout?: EmailLayout | false };
  /** Push notification (to the registered devices of `to.user`). */
  push?: PushContent;
}

/** What a push notification shows. */
export interface PushContent {
  /** Default: subject, else the app's name. */
  title?: string;
  /** Default: text. */
  text?: string;
  /** http(s) URL opened when the notification is tapped. */
  link?: string;
  /** Notifications with the same tag replace each other on the device (newest wins). */
  tag?: string;
}

/** A WhatsApp Cloud API template object exactly as Meta defines it; relayed unchanged. */
export interface MetaTemplate {
  name: string;
  language: { code: string; [k: string]: unknown };
  components?: Array<{ type: string; [k: string]: unknown }>;
  [k: string]: unknown;
}

export interface SendMessageRequest {
  /**
   * `user`: a person by Entra object id; RelayBoss sends to their contact's phone and email (phone or email given
   * here take the place of the contact's own) and a push notification to every device they registered.
   */
  to: { phone?: string; email?: string; user?: string };
  content: MessageContent;
  /**
   * Provider-specific WhatsApp payloads, relayed as given. `meta.template` is sent to the Meta Cloud API instead of
   * the text (needed outside the 24-hour window); Evolution ignores it.
   */
  whatsapp?: { meta?: { template: MetaTemplate } };
  /** "auto" (default) or a forced list. */
  channels?: "auto" | Channel[];
  /** Ids from uploadAttachment(). */
  attachments?: string[];
  from?: { email?: string; sms?: string };
}

export interface PlanEntry {
  channel: Channel;
  decision: "send" | "fallback" | "skip";
  reason_code: string;
  reason: string;
  sender?: string | null;
  checked_at?: string;
  fallback_after_minutes?: number;
  /** WhatsApp skipped because its instance is disconnected: since when. */
  disconnected_since?: string;
  /** reason_code whatsapp_failed: the delivery error WhatsApp failed with, e.g. whatsapp_template_required. */
  whatsapp_error?: string;
  /** Push: devices the person had registered when the message was accepted. */
  devices?: number;
}

export interface ChannelError {
  code: DeliveryErrorCode;
  reason: string;
  retryable: boolean;
  provider_code: string | number | null;
  provider_message: string | null;
}

export interface MessageChannel {
  id: string | null;
  channel: Channel;
  status: Status;
  sender: string | null;
  provider: string | null;
  provider_message_id: string | null;
  attempts: number;
  skip_reason: { code: string; reason: string } | null;
  error: ChannelError | null;
  fallback_for: string | null;
  replaced_by: string | null;
  scheduled_at: string | null;
  timestamps: Partial<Record<"queued_at" | "sent_at" | "delivered_at" | "read_at" | "failed_at" | "skipped_at" | "cancelled_at", string>>;
  timeline: Array<{ status: Status; at: string; note?: string }>;
  provider_response: Record<string, unknown> | null;
}

export interface Message {
  id: string;
  object: "message";
  app: string;
  /** The email subject, when one was given (null once redacted). */
  subject: string | null;
  status: Status;
  /** `user`: the Entra object id when sent with `to.user`. */
  to: { phone: string | null; email: string | null; user: string | null };
  plan: PlanEntry[];
  channels: MessageChannel[];
  created_at: string;
  updated_at: string;
  links: { self: string };
}

export interface Attachment {
  id: string;
  filename: string;
  content_type: string;
  size: number;
  sha256: string;
  expires_at: string;
}

/** A recipient this app must not message on `channel` (null = every channel). `app` null = set by an admin for every app. */
export interface OptOut {
  id: string;
  kind: "phone" | "email";
  value: string;
  app: string | null;
  channel: AddressChannel | null;
  reason: string | null;
  source: "admin" | "app";
  created_at: string;
}

export interface NewOptOut {
  kind: "phone" | "email";
  value: string;
  /** whatsapp or sms for a phone; leave out to opt out of every channel for this app. */
  channel?: AddressChannel;
  reason?: string;
}

/** A person's push device (browser push subscription). The endpoint itself is never returned. */
export interface Device {
  id: string;
  /** Entra object id of the person (lower case). */
  user: string;
  /** App that registered (or last refreshed) it. */
  app: string;
  label: string | null;
  user_agent: string | null;
  /** Host of the push service, e.g. fcm.googleapis.com. */
  push_service: string;
  created_at: string;
  last_seen_at: string;
  last_pushed_at: string | null;
}

/** A browser push subscription for a person: `endpoint` and `keys` from PushSubscription.toJSON(). */
export interface RegisterDevice {
  user: string;
  endpoint: string;
  keys: { p256dh: string; auth: string };
  /** Shown to the person, e.g. "Chrome on Android". */
  label?: string;
  user_agent?: string;
}

export type WebhookEventType = "message.sent" | "message.delivered" | "message.read" | "message.failed" | "message.fallback";

export interface WebhookEvent {
  id: string;
  object: "event";
  type: WebhookEventType;
  created_at: string;
  data: { channel: MessageChannel | null; message: Message };
}

/** RFC 9457 problem details as RelayBoss returns them. */
export interface Problem {
  type: string;
  title: string;
  status: number;
  code: string;
  detail: string;
  hint: string;
  request_id: string | null;
  errors?: Array<{ field: string; code: string; message: string }>;
  [extension: string]: unknown;
}

/** A non-2xx answer from RelayBoss. `code` is stable; branch on it. */
export class RelayBossError extends Error {
  readonly status: number;
  readonly code: string;
  readonly hint: string;
  readonly requestId: string | null;
  /** Seconds to wait (429/503), from Retry-After. */
  readonly retryAfter: number | null;

  constructor(
    readonly problem: Problem,
    retryAfter: number | null = null,
  ) {
    super(`${problem.code}: ${problem.detail}`);
    this.name = "RelayBossError";
    this.status = problem.status;
    this.code = problem.code;
    this.hint = problem.hint;
    this.requestId = problem.request_id;
    this.retryAfter = retryAfter;
  }
}

export interface ClientOptions {
  /** e.g. "https://relay.example.com" */
  baseUrl: string;
  /** App API key, rb_<app>_... */
  apiKey: string;
  fetch?: typeof fetch;
  /** Per-request timeout. Default 30 s. */
  timeoutMs?: number;
}

export interface RequestOptions {
  /** Sent as X-Request-Id; echoed in errors as request_id. */
  requestId?: string;
}

export interface SendResult {
  message: Message;
  /** True when the Idempotency-Key matched an earlier request and the original message came back. */
  replayed: boolean;
  requestId: string | null;
}

export class RelayBoss {
  private readonly base: string;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly options: ClientOptions) {
    this.base = options.baseUrl.replace(/\/+$/, "");
    this.fetchFn = options.fetch ?? fetch;
  }

  private async call(path: string, init: RequestInit, opts: RequestOptions = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${this.options.apiKey}`);
    headers.set("accept", "application/json, application/problem+json");
    if (opts.requestId) headers.set("x-request-id", opts.requestId);
    const res = await this.fetchFn(`${this.base}${path}`, {
      ...init,
      headers,
      signal: init.signal ?? AbortSignal.timeout(this.options.timeoutMs ?? 30_000),
    });
    if (res.ok) return res;
    const text = await res.text();
    let problem: Problem;
    try {
      problem = JSON.parse(text) as Problem;
      if (typeof problem?.code !== "string") throw new Error("not a problem");
    } catch {
      problem = {
        type: "about:blank",
        title: res.statusText || "Error",
        status: res.status,
        code: res.status >= 500 ? "internal_error" : "http_error",
        detail: text.slice(0, 500) || `HTTP ${res.status}`,
        hint: "",
        request_id: res.headers.get("x-request-id"),
      };
    }
    const ra = Number(res.headers.get("retry-after"));
    throw new RelayBossError(problem, Number.isFinite(ra) && ra > 0 ? ra : null);
  }

  /**
   * POST /v1/messages. Pass an idempotency key to make retries safe: the same key and body return the
   * original message (`replayed: true`); the same key with another body throws `idempotency_conflict`.
   */
  async sendMessage(body: SendMessageRequest, opts: RequestOptions & { idempotencyKey?: string } = {}): Promise<SendResult> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (opts.idempotencyKey) headers["idempotency-key"] = opts.idempotencyKey;
    const res = await this.call("/v1/messages", { method: "POST", headers, body: JSON.stringify(body) }, opts);
    return {
      message: (await res.json()) as Message,
      replayed: res.headers.get("idempotent-replayed") === "true",
      requestId: res.headers.get("x-request-id"),
    };
  }

  /** GET /v1/messages/{id}: overall and per-channel status, errors and timeline. */
  async getMessage(id: string, opts: RequestOptions = {}): Promise<Message> {
    const res = await this.call(`/v1/messages/${encodeURIComponent(id)}`, { method: "GET" }, opts);
    return (await res.json()) as Message;
  }

  /** POST /v1/attachments: upload a file, or let RelayBoss fetch a URL (host must be allowed by the operator). */
  async uploadAttachment(
    input: { file: Blob; filename: string } | { url: string; filename?: string },
    opts: RequestOptions = {},
  ): Promise<Attachment> {
    let init: RequestInit;
    if ("url" in input) {
      init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) };
    } else {
      const form = new FormData();
      form.append("file", input.file, input.filename);
      init = { method: "POST", body: form };
    }
    const res = await this.call("/v1/attachments", init, opts);
    return (await res.json()) as Attachment;
  }

  /** GET /v1/opt-outs: this app's opt-outs (needs opt-outs:read). */
  async listOptOuts(
    filter: { kind?: "phone" | "email"; value?: string; channel?: AddressChannel } = {},
    opts: RequestOptions = {},
  ): Promise<OptOut[]> {
    const q = new URLSearchParams(Object.entries(filter).filter((e): e is [string, string] => Boolean(e[1])));
    const res = await this.call(`/v1/opt-outs${q.size ? `?${q}` : ""}`, { method: "GET" }, opts);
    return ((await res.json()) as { items: OptOut[] }).items;
  }

  /** POST /v1/opt-outs: stop this app's messages to a recipient on one channel or all (needs opt-outs:write). Safe to repeat. */
  async addOptOut(body: NewOptOut, opts: RequestOptions = {}): Promise<OptOut> {
    const res = await this.call(
      "/v1/opt-outs",
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
      opts,
    );
    return (await res.json()) as OptOut;
  }

  /** GET /v1/push/public-key: the VAPID key for PushManager.subscribe() (needs inbox:proxy). */
  async pushPublicKey(opts: RequestOptions = {}): Promise<string> {
    const res = await this.call("/v1/push/public-key", { method: "GET" }, opts);
    return ((await res.json()) as { public_key: string }).public_key;
  }

  /** POST /v1/devices: register or refresh a person's push device (needs inbox:proxy). `created` is false on a refresh. */
  async registerDevice(body: RegisterDevice, opts: RequestOptions = {}): Promise<{ device: Device; created: boolean }> {
    const res = await this.call(
      "/v1/devices",
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
      opts,
    );
    return { device: (await res.json()) as Device, created: res.status === 201 };
  }

  /** GET /v1/devices?user=: a person's push devices, most recently seen first (needs inbox:proxy). */
  async listDevices(user: string, opts: RequestOptions = {}): Promise<Device[]> {
    const res = await this.call(`/v1/devices?${new URLSearchParams({ user })}`, { method: "GET" }, opts);
    return ((await res.json()) as { items: Device[] }).items;
  }

  /** DELETE /v1/devices/{id}: remove a push device (needs inbox:proxy). */
  async removeDevice(id: string, opts: RequestOptions = {}): Promise<Device> {
    const res = await this.call(`/v1/devices/${encodeURIComponent(id)}`, { method: "DELETE" }, opts);
    return (await res.json()) as Device;
  }

  /** POST /v1/devices/unregister: remove a push device by its PushSubscription.endpoint (needs inbox:proxy). */
  async unregisterDevice(endpoint: string, opts: RequestOptions = {}): Promise<Device> {
    const res = await this.call(
      "/v1/devices/unregister",
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ endpoint }) },
      opts,
    );
    return (await res.json()) as Device;
  }

  /** DELETE /v1/opt-outs/{id}: remove one of this app's opt-outs (needs opt-outs:write). */
  async removeOptOut(id: string, opts: RequestOptions = {}): Promise<OptOut> {
    const res = await this.call(`/v1/opt-outs/${encodeURIComponent(id)}`, { method: "DELETE" }, opts);
    return (await res.json()) as OptOut;
  }
}

function toHex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export class WebhookVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebhookVerificationError";
  }
}

/**
 * Verify a status webhook and return its event. `rawBody` must be the body exactly as received;
 * `signature` is the RelayBoss-Signature header (`t=<unix>,v1=<hex>`). Rejects signatures older or newer than
 * `toleranceSeconds` (default 300).
 */
export async function verifyWebhook(
  secret: string,
  rawBody: string,
  signature: string | null | undefined,
  options: { toleranceSeconds?: number; now?: Date } = {},
): Promise<WebhookEvent> {
  const parts = Object.fromEntries(
    (signature ?? "")
      .split(",")
      .map((p) => p.trim().split("="))
      .filter((kv): kv is [string, string] => kv.length === 2 && Boolean(kv[0]) && Boolean(kv[1])),
  );
  const t = Number(parts.t);
  if (!parts.t || !parts.v1 || !Number.isFinite(t)) throw new WebhookVerificationError("missing or malformed RelayBoss-Signature");
  const now = Math.floor((options.now ?? new Date()).getTime() / 1000);
  if (Math.abs(now - t) > (options.toleranceSeconds ?? 300)) throw new WebhookVerificationError("signature timestamp outside tolerance");
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const expected = toHex(await crypto.subtle.sign("HMAC", key, enc.encode(`${parts.t}.${rawBody}`)));
  if (!safeEqual(expected, parts.v1)) throw new WebhookVerificationError("signature mismatch");
  return JSON.parse(rawBody) as WebhookEvent;
}
