import type { Channel } from "./types";

/**
 * What an app sends with POST /v1/messages. `text` is the fallback for every channel; `sms` and `whatsapp`
 * override it for their channel. Email needs `subject`; its body is `html` as given (sanitized), else
 * `markdown` or `text` rendered in the built-in email layout. The plain-text part of an email is always `text`.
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

/** Channels the content can go out on: every phone channel; email only with a subject. */
export function contentChannels(content: MessageContent): Set<Channel> {
  const out = new Set<Channel>(["whatsapp", "sms"]);
  if (has(content.subject)) out.add("email");
  return out;
}
