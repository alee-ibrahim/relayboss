import type { Channel } from "./types";

/**
 * What an app sends with POST /v1/messages. `text` is the fallback for every channel; `sms` and `whatsapp`
 * override it for their channel. Email needs `subject`; its body is `html` as given (sanitized), else
 * `markdown` or `text` rendered in the built-in email layout. The plain-text part of an email is always `text`.
 * RelayBoss adds no branding: the layout's header and footer are the app's (`email_layout`), and empty by default.
 */
export interface MessageContent {
  subject?: string | null;
  text: string;
  html?: string | null;
  markdown?: string | null;
  sms?: string | null;
  whatsapp?: string | null;
  /**
   * WhatsApp through Meta: the app's own Cloud API payload (`whatsapp.meta` on the request), relayed unchanged.
   * Evolution ignores it.
   */
  whatsapp_meta?: WhatsAppMetaPayload | null;
  /**
   * Email layout for `markdown`/`text` bodies, resolved when the message is accepted (the message's
   * `content.email.layout` over the app's default). `false`: no layout at all (Markdown HTML as is, or text only).
   */
  email_layout?: EmailLayoutOptions | false | null;
  /** Push notification fields (`content.push` on the request). Title defaults to `subject`, then the app's name. */
  push?: PushContent | null;
}

/** What a push notification shows: title, body text, where a tap goes and the tag that collapses repeats. */
export interface PushContent {
  title?: string | null;
  /** Body text (default: `text`). */
  text?: string | null;
  /** http(s) URL opened when the notification is tapped. */
  link?: string | null;
  /** Notifications with the same tag replace each other on the device (newest wins). */
  tag?: string | null;
  /** "high" wakes a sleeping device; "normal" (default) may wait until it is in use. */
  urgency?: "normal" | "high" | null;
  /** Seconds the push service keeps it for a device it cannot reach, then drops it. */
  ttl?: number | null;
  /** Push it again every `every` seconds, `times` times, until its inbox item is read. */
  repeat?: PushRepeat | null;
}

export interface PushRepeat {
  every: number;
  times: number;
}

/** Header, footer and preheader an app puts around its email. RelayBoss adds none of its own. */
export interface EmailLayoutOptions {
  header?: { name?: string | null; logoUrl?: string | null; href?: string | null } | null;
  /** Markdown, shown small and muted below a hairline. */
  footer?: string | null;
  /** Inbox preview line. Default: the first line of `text`. */
  preheader?: string | null;
}

/**
 * The layout a message uses: the message's own over the app's default, field by field (`null` clears a field the
 * app default sets). `false` on the message means no layout. Undefined when nothing is left.
 */
export function resolveEmailLayout(
  appDefault: EmailLayoutOptions | null | undefined,
  own: EmailLayoutOptions | false | null | undefined,
): EmailLayoutOptions | false | undefined {
  if (own === false) return false;
  const merged: EmailLayoutOptions = { ...appDefault, ...own };
  const out: EmailLayoutOptions = {};
  const h = merged.header;
  if (h && (has(h.name) || has(h.logoUrl))) {
    out.header = {};
    if (has(h.name)) out.header.name = h.name.trim();
    if (has(h.logoUrl)) out.header.logoUrl = h.logoUrl.trim();
    if (has(h.href)) out.header.href = h.href.trim();
  }
  if (has(merged.footer)) out.footer = merged.footer;
  if (has(merged.preheader)) out.preheader = merged.preheader.trim();
  return Object.keys(out).length ? out : undefined;
}

/** A Meta Cloud API `template` object, exactly as Meta defines it. */
export interface MetaTemplatePayload {
  name: string;
  language: { code: string; [k: string]: unknown };
  components?: Array<Record<string, unknown>>;
  [k: string]: unknown;
}

export interface WhatsAppMetaPayload {
  template?: MetaTemplatePayload;
}

const has = (s: string | null | undefined): s is string => typeof s === "string" && s.trim().length > 0;

/** The text an SMS or WhatsApp message carries: the channel's own text, else `text`. */
export function phoneText(content: MessageContent, channel: "sms" | "whatsapp"): string {
  const own = content[channel];
  return has(own) ? own : content.text;
}

/** Push body text: `content.push.text`, else `text`. */
export function pushText(content: MessageContent): string {
  const own = content.push?.text;
  return has(own) ? own : content.text;
}

/** Channels the content can go out on: every phone channel and push; email only with a subject. */
export function contentChannels(content: MessageContent): Set<Channel> {
  const out = new Set<Channel>(["whatsapp", "sms", "push"]);
  if (has(content.subject)) out.add("email");
  return out;
}
