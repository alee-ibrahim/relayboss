import type { DeliveryError } from "./errors";

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Status a provider reports for a message, mapped onto RelayBoss delivery statuses. */
export type ProviderStatus = "sent" | "delivered" | "read" | "failed";

export interface SendResult {
  providerMessageId: string;
  status: ProviderStatus;
  /** Set when the provider accepted the request but already reports the recipient as failed. */
  error?: DeliveryError;
}

export interface MediaFile {
  filename: string;
  contentType: string;
  size: number;
  data: Uint8Array;
}

/** A Meta Cloud API template object, as the app sent it: `{ name, language: { code }, components? }`. */
export interface MetaTemplate {
  name: string;
  language: { code: string; [k: string]: unknown };
  components?: Array<Record<string, unknown>>;
  [k: string]: unknown;
}

/** Meta-only payload the app supplies; relayed to the Cloud API unchanged. Other providers ignore it. */
export interface WhatsAppMeta {
  template?: MetaTemplate;
}

export interface WhatsAppMessage {
  /** E.164 digits without "+". */
  to: string;
  text: string;
  /** Meta: when it has a template, that template is sent instead of `text`. Ignored by Evolution. */
  meta?: WhatsAppMeta;
  media?: MediaFile[];
  /** Sending identity: Evolution instance name or Meta phone_number_id. Default: the provider's configured one. */
  from?: string;
}

export interface ConnectionStatus {
  provider: string;
  connected: boolean;
  state: string;
  detail?: Record<string, unknown>;
}

/** WhatsApp Web session state of a sending instance (Evolution). */
export type ConnectionState = "open" | "connecting" | "close";

/** A CONNECTION_UPDATE from the provider: the instance's session went up, is reconnecting or went down. */
export interface ConnectionUpdate {
  instance: string;
  state: ConnectionState;
  /** Provider status code, e.g. Baileys' 401 (logged out) or 428 (connection closed). */
  statusReason?: number;
  /** Stable reason code derived from statusReason, e.g. "logged_out". */
  reason?: string;
}

/**
 * What the provider itself says a message cost or will be billed as. Any field may be missing: MsgOwl documents
 * none of them today, Meta reports the pricing category and whether the message is billable, never an amount.
 */
export interface ProviderCost {
  /** Amount charged, in the provider account's currency (unknown currency: the caller's rate currency is used). */
  amount?: number;
  /** Billed units: SMS segments (parts), WhatsApp messages/conversations. */
  units?: number;
  /** Meta: false when the message is free (service window, free entry point). */
  billable?: boolean;
  /** Meta pricing category: marketing, utility, authentication, service, ... */
  category?: string;
  /** Meta pricing model (CBP, PMP) and type (regular, free_customer_service, free_entry_point). */
  pricing_model?: string;
  type?: string;
}

export interface StatusUpdate {
  providerMessageId: string;
  status: ProviderStatus;
  recipient?: string;
  /** Normalized failure, when status is "failed". */
  error?: DeliveryError;
  /** The provider's own status value(s), verbatim. */
  raw?: Record<string, unknown>;
  at?: Date;
  /** Cost or billing information the provider reported with this status, when it reports any. */
  cost?: ProviderCost;
}

export interface WhatsAppProvider {
  readonly name: "evolution" | "meta";
  send(message: WhatsAppMessage): Promise<SendResult>;
  /** true/false per number, or null when the provider cannot tell. */
  checkNumbers(phones: string[]): Promise<Record<string, boolean | null>>;
  connection(): Promise<ConnectionStatus>;
  /** Parse a status webhook body into updates. */
  parseWebhook(body: unknown): StatusUpdate[];
}

export interface SmsMessage {
  to: string;
  body: string;
  /** Sender ID (alphanumeric header). Default: the provider's configured one. */
  senderId?: string;
}

export interface SmsSenderId {
  name: string;
  /** Provider status, e.g. "approved" or "pending verification". */
  status: string;
}

export interface SmsProvider {
  readonly name: string;
  send(message: SmsMessage): Promise<SendResult>;
  /** Poll the provider for the current status of a sent message. */
  getStatus(providerMessageId: string): Promise<StatusUpdate>;
  /** Sender IDs registered with the provider, when it can list them. */
  listSenderIds?(): Promise<SmsSenderId[]>;
  /** Remaining account balance, when the provider can tell. */
  getBalance?(): Promise<number | null>;
}

export interface EmailMessage {
  to: string;
  from: string;
  /** Display name shown with the from address. */
  fromName?: string;
  replyTo?: string;
  subject: string;
  html?: string;
  text: string;
  attachments?: MediaFile[];
}

export interface EmailProvider {
  readonly name: string;
  send(message: EmailMessage): Promise<SendResult>;
}
