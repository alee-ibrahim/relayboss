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

/** POST /v1/notifications: a notification to a person (push and inbox; approvals also WhatsApp). */
export interface SendNotificationRequest {
  /** The person, by Entra object id. */
  to: { user: string };
  /** true: WhatsApp (SMS fallback), push with urgency high, and the inbox. false (default): push and inbox only. */
  approval?: boolean;
  /** The app's event name (<= 64), shown and filterable in the inbox, e.g. "ticket_updated". */
  kind: string;
  /** <= 200 characters. */
  title: string;
  /** Plain text, <= 1000 characters. */
  text: string;
  /** Where a tap goes; must be on the app's link origin (422 link_not_allowed). */
  link?: string;
  /** Newer notifications with the same group replace older ones on the device. */
  group?: string;
  /** true: the push shows only "New item in <app>"; title and text only in the inbox. */
  sensitive?: boolean;
  /** Push: "high" wakes a sleeping device. Default "normal", "high" for approvals. */
  urgency?: "normal" | "high";
  /** Push: seconds until an undelivered push is dropped (default 24 hours). */
  ttl?: number;
  /** Push it again every `every` seconds (10-60), `times` times (1-5), until it is marked read. */
  repeat?: { every: number; times: number };
  /** WhatsApp text of an approval (default: title, text and link). Ignored when approval is false. */
  whatsapp?: { text?: string };
}

export interface Notification {
  id: string;
  object: "notification";
  app: string;
  /** Entra object id of the person (lower case). */
  user: string;
  approval: boolean;
  status: Status;
  inbox_item: string;
  /** When the inbox item was marked read. */
  read_at: string | null;
  /**
   * push (with the device count), and whatsapp (sms after a fallback) for approvals. A skipped channel has its skip
   * reason code in `reason`: no_push_device, no_contact (no contact has the id) or no_address (no phone).
   */
  channels: Array<{ channel: Channel; status: Status; devices?: number; reason?: string }>;
  created_at: string;
  links: { self: string };
}

export interface NotificationResult {
  notification: Notification;
  /** True when the Idempotency-Key matched an earlier request and the original notification came back. */
  replayed: boolean;
  requestId: string | null;
}

/** An item of a person's inbox. */
export interface InboxItem {
  id: string;
  /** Id of the notification. */
  notification: string;
  app: string;
  app_name: string;
  kind: string;
  approval: boolean;
  /** Null after the content retention period: show it as removed. */
  title: string | null;
  text: string | null;
  link: string | null;
  group: string | null;
  created_at: string;
  read_at: string | null;
}

export interface InboxPage {
  items: InboxItem[];
  /** All the person's unread items (filters and cursor ignored), for the badge. */
  unread_count: number;
  /** Null on the last page. */
  next_cursor: string | null;
}

export interface InboxQuery {
  user: string;
  /** 1-100, default 30. */
  limit?: number;
  cursor?: string;
  /** Unread items only. */
  unread?: boolean;
  /** Only this app's items. */
  app?: string;
  /** Approvals only. */
  approval?: boolean;
}

/** What the service worker receives in every push (JSON). */
export interface PushPayload {
  /** Message (notification) id. */
  id: string;
  /** Inbox item of a notification; null for a plain message. */
  inbox_item: string | null;
  app: string;
  app_name: string;
  /** The notification's kind; null for a plain message. */
  kind: string | null;
  approval: boolean;
  /** For a sensitive item: the app name. */
  title: string;
  /** For a sensitive item: "New item in <app name>". */
  body: string;
  link: string | null;
  tag: string | null;
}

export type WebhookEventType = "message.sent" | "message.delivered" | "message.read" | "message.failed" | "message.fallback";
export type InboxWebhookEventType = "inbox.created" | "inbox.read";

export interface WebhookEvent {
  id: string;
  object: "event";
  type: WebhookEventType;
  created_at: string;
  data: { channel: MessageChannel | null; message: Message };
}

/** Sent to the front app (the app with an inbox:proxy key) when an inbox item is created or read. */
export interface InboxWebhookEvent {
  id: string;
  object: "event";
  type: InboxWebhookEventType;
  created_at: string;
  data: { user: string; item: InboxItem; unread_count: number };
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

  /**
   * POST /v1/notifications: notify a person (needs messages:send). Pass an idempotency key to make retries safe: the
   * same key and body return the original notification (`replayed: true`).
   */
  async sendNotification(body: SendNotificationRequest, opts: RequestOptions & { idempotencyKey?: string } = {}): Promise<NotificationResult> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (opts.idempotencyKey) headers["idempotency-key"] = opts.idempotencyKey;
    const res = await this.call("/v1/notifications", { method: "POST", headers, body: JSON.stringify(body) }, opts);
    return {
      notification: (await res.json()) as Notification,
      replayed: res.headers.get("idempotent-replayed") === "true",
      requestId: res.headers.get("x-request-id"),
    };
  }

  /** GET /v1/notifications/{id}: one of this app's notifications with its current status (needs messages:read). */
  async getNotification(id: string, opts: RequestOptions = {}): Promise<Notification> {
    const res = await this.call(`/v1/notifications/${encodeURIComponent(id)}`, { method: "GET" }, opts);
    return (await res.json()) as Notification;
  }

  /** POST /v1/notifications/{id}/read: the person acted in this app; mark the inbox item read (needs messages:send). */
  async markNotificationRead(id: string, opts: RequestOptions = {}): Promise<Notification> {
    const res = await this.call(`/v1/notifications/${encodeURIComponent(id)}/read`, { method: "POST" }, opts);
    return (await res.json()) as Notification;
  }

  /**
   * POST /v1/notifications/read: the person read a conversation in this app; mark all their unread inbox items from
   * this app with this `group` read (needs messages:send). Safe to repeat (a repeat marks 0).
   */
  async markNotificationsRead(input: { user: string; group: string }, opts: RequestOptions = {}): Promise<{ marked: number }> {
    const res = await this.call(
      "/v1/notifications/read",
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ user: input.user, group: input.group }) },
      opts,
    );
    return (await res.json()) as { marked: number };
  }

  /** GET /v1/inbox: a person's inbox, newest first (needs inbox:proxy). */
  async listInbox(query: InboxQuery, opts: RequestOptions = {}): Promise<InboxPage> {
    const q = new URLSearchParams({ user: query.user });
    if (query.limit) q.set("limit", String(query.limit));
    if (query.cursor) q.set("cursor", query.cursor);
    if (query.unread) q.set("unread", "1");
    if (query.app) q.set("app", query.app);
    if (query.approval) q.set("approval", "1");
    const res = await this.call(`/v1/inbox?${q}`, { method: "GET" }, opts);
    return (await res.json()) as InboxPage;
  }

  /** POST /v1/inbox/{id}/read: mark one of a person's items read (needs inbox:proxy). Safe to repeat. */
  async markInboxRead(id: string, user: string, opts: RequestOptions = {}): Promise<{ item: InboxItem; unread_count: number }> {
    const res = await this.call(
      `/v1/inbox/${encodeURIComponent(id)}/read`,
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ user }) },
      opts,
    );
    return (await res.json()) as { item: InboxItem; unread_count: number };
  }

  /** POST /v1/inbox/read-all: mark all of a person's items read, or one app's (needs inbox:proxy). */
  async markAllInboxRead(user: string, app?: string, opts: RequestOptions = {}): Promise<{ marked: number; unread_count: number }> {
    const res = await this.call(
      "/v1/inbox/read-all",
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(app ? { user, app } : { user }) },
      opts,
    );
    return (await res.json()) as { marked: number; unread_count: number };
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
 * `toleranceSeconds` (default 300). The front app also gets inbox events: use
 * `verifyWebhook<WebhookEvent | InboxWebhookEvent>(...)` and branch on `type`.
 */
export async function verifyWebhook<E extends WebhookEvent | InboxWebhookEvent = WebhookEvent>(
  secret: string,
  rawBody: string,
  signature: string | null | undefined,
  options: { toleranceSeconds?: number; now?: Date } = {},
): Promise<E> {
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
  return JSON.parse(rawBody) as E;
}
