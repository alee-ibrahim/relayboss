import { DEFAULT_THAANA_FONT_CSS } from "@relayboss/email";
import { vapidKeyProblem } from "@relayboss/providers";
import { z } from "zod";

const bool = z
  .enum(["true", "false", "1", "0", ""])
  .optional()
  .transform((v) => v === "true" || v === "1");

const currency = z
  .string()
  .trim()
  .transform((v) => v.toUpperCase())
  .pipe(z.string().regex(/^[A-Z]{3}$/, "a 3-letter currency code such as MVR or USD"));

const schema = z.object({
  PORT: z.coerce.number().int().default(8080),
  /** Public base URL of this service; used to build signed download links for SMS. */
  PUBLIC_BASE_URL: z.url().default("http://localhost:8080"),
  DATABASE_URL: z.string().min(1),
  /** 32+ random bytes; signs download links and outgoing app webhooks. */
  SIGNING_SECRET: z.string().min(32),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),

  DEFAULT_COUNTRY_CODE: z.string().regex(/^\d{1,3}$/).default("960"),
  LOCAL_NUMBER_LENGTH: z.coerce.number().int().default(7),
  WHATSAPP_LOOKUP_TTL_DAYS: z.coerce.number().int().positive().default(30),
  SMS_FALLBACK_MINUTES: z.coerce.number().int().positive().default(10),
  SMS_MAX_SEGMENTS: z.coerce.number().int().positive().default(3),
  DOWNLOAD_LINK_DAYS: z.coerce.number().int().positive().default(7),
  ATTACHMENT_RETENTION_DAYS: z.coerce.number().int().positive().default(30),
  /** Days the admin message log keeps message content and sent bodies (email HTML, SMS/WhatsApp text); metadata stays. */
  MESSAGE_CONTENT_RETENTION_DAYS: z.coerce.number().int().positive().default(90),
  /** Never store sent bodies, and hide the message content in the admin views (recipients, senders and statuses are still logged). */
  MESSAGE_CONTENT_REDACT: bool.default(false),
  ATTACHMENT_MAX_BYTES: z.coerce.number().int().positive().default(25 * 1024 * 1024),
  /** Comma-separated hostnames attachments may be fetched from by URL. Empty = URL fetch disabled. */
  ATTACHMENT_URL_ALLOWED_HOSTS: z.string().default(""),

  S3_ENDPOINT: z.string().optional(),
  S3_REGION: z.string().default("us-east-1"),
  S3_BUCKET: z.string().default("relayboss"),
  S3_ACCESS_KEY_ID: z.string().default(""),
  S3_SECRET_ACCESS_KEY: z.string().default(""),
  S3_FORCE_PATH_STYLE: bool.default(true),

  WHATSAPP_PROVIDER: z.enum(["evolution", "meta", "none"]).default("none"),
  EVOLUTION_BASE_URL: z.string().optional(),
  EVOLUTION_API_KEY: z.string().optional(),
  EVOLUTION_INSTANCE: z.string().optional(),
  /** Shared secret Evolution must send (query ?token= or header x-relayboss-token) on its webhook. */
  EVOLUTION_WEBHOOK_TOKEN: z.string().optional(),

  META_ACCESS_TOKEN: z.string().optional(),
  META_PHONE_NUMBER_ID: z.string().optional(),
  META_API_VERSION: z.string().default("v25.0"),
  META_APP_SECRET: z.string().optional(),
  META_VERIFY_TOKEN: z.string().optional(),

  SMS_PROVIDER: z.enum(["msgowl", "none"]).default("none"),
  MSGOWL_ACCESS_KEY: z.string().optional(),
  MSGOWL_SENDER_ID: z.string().optional(),
  MSGOWL_BASE_URL: z.string().default("https://rest.msgowl.com"),
  /** MsgOwl allows 50 POST/min per account; stay a little under. */
  MSGOWL_SENDS_PER_MINUTE: z.coerce.number().int().positive().default(45),
  /**
   * What MsgOwl's GET /balance number is: SMS credits left (default; one credit per segment sent) or money in
   * COST_SMS_CURRENCY (older prepaid accounts).
   */
  MSGOWL_BALANCE_UNIT: z.enum(["credits", "currency"]).default("credits"),
  /** Alert operators (hourly check) when the SMS balance drops below this, in MSGOWL_BALANCE_UNIT (credits by default). 0 = off. */
  SMS_BALANCE_ALERT_BELOW: z.coerce.number().nonnegative().default(0),
  /**
   * Also alert when the balance runs out in fewer than this many days at the account's burn rate (the drop of the
   * balance over the last 7 days, all systems sharing the account). 0 = off.
   */
  SMS_BALANCE_ALERT_DAYS: z.coerce.number().nonnegative().default(14),

  /**
   * Cost rate table (defaults; an admin can override them in the UI). Each rate has its own currency; analytics
   * convert to COST_DISPLAY_CURRENCY with COST_FX_RATES ("USD=15.42,EUR=16.6": display-currency units per 1 unit).
   */
  COST_DISPLAY_CURRENCY: currency.default("MVR"),
  COST_FX_RATES: z.string().default("USD=15.42"),
  /** SMS: price of one segment (GSM-7 160/153 characters, UCS-2/Thaana 70/67). */
  COST_SMS_PER_SEGMENT: z.coerce.number().nonnegative().default(0.2),
  COST_SMS_CURRENCY: currency.default("MVR"),
  /** WhatsApp through Evolution (WhatsApp Web): no per-message charge. */
  COST_WHATSAPP_EVOLUTION_PER_MESSAGE: z.coerce.number().nonnegative().default(0),
  COST_WHATSAPP_EVOLUTION_CURRENCY: currency.default("USD"),
  /** WhatsApp through Meta: price per billable message, by the pricing category in Meta's status webhooks. */
  COST_META_MARKETING: z.coerce.number().nonnegative().default(0),
  COST_META_UTILITY: z.coerce.number().nonnegative().default(0),
  COST_META_AUTHENTICATION: z.coerce.number().nonnegative().default(0),
  COST_META_SERVICE: z.coerce.number().nonnegative().default(0),
  COST_META_CURRENCY: currency.default("USD"),
  /** Email (Cloudflare Email Service): price per 1,000 after a free allowance per calendar month (UTC). */
  COST_EMAIL_PER_1000: z.coerce.number().nonnegative().default(0.35),
  COST_EMAIL_FREE_PER_MONTH: z.coerce.number().int().nonnegative().default(3000),
  COST_EMAIL_CURRENCY: currency.default("USD"),

  EMAIL_PROVIDER: z.enum(["cloudflare", "none"]).default("none"),
  CLOUDFLARE_ACCOUNT_ID: z.string().optional(),
  CLOUDFLARE_API_TOKEN: z.string().optional(),
  /** Fallback from-address when an app has no email sender of its own. */
  EMAIL_FROM: z.string().optional(),
  EMAIL_REPLY_TO: z.string().optional(),
  /** Comma-separated domains app email senders may use. Empty = only the domain of EMAIL_FROM. */
  EMAIL_ALLOWED_DOMAINS: z.string().default(""),
  /**
   * Stylesheet with Thaana web fonts, linked in built-in-layout emails that contain Dhivehi (default: Faruma from
   * fonts.mv). Only mail apps that load web fonts use it. Empty = none (installed fonts only).
   */
  EMAIL_THAANA_FONT_CSS: z
    .string()
    .trim()
    .default(DEFAULT_THAANA_FONT_CSS)
    .refine((v) => v === "" || /^https:\/\/[^\s"'<>]+$/i.test(v), "an https URL of a stylesheet, or empty for none"),
  /**
   * Delivery events from Cloudflare Email Service: the id of the Cloudflare Queue that an Email Sending event
   * subscription publishes to (delivered, deferred, bounced, failed, rejected, complained). RelayBoss pulls it every
   * minute over the Queues HTTP pull API. Unset = no events (email stays "sent" once Cloudflare accepted it).
   */
  CLOUDFLARE_EMAIL_EVENTS_QUEUE_ID: z.string().trim().optional(),
  /** API token with Queues Read and Write on CLOUDFLARE_ACCOUNT_ID (pull and acknowledge). Required with the queue id. */
  CLOUDFLARE_QUEUES_API_TOKEN: z.string().trim().optional(),

  /**
   * Push notifications to people's browsers and installed web apps (Web Push with VAPID). The devices are registered
   * through POST /v1/devices by the app that owns the service worker.
   */
  PUSH_PROVIDER: z.enum(["webpush", "none"]).default("none"),
  /** VAPID key pair, base64url (generate once with `pnpm dlx web-push generate-vapid-keys`). Keep the private key secret. */
  VAPID_PUBLIC_KEY: z.string().trim().optional(),
  VAPID_PRIVATE_KEY: z.string().trim().optional(),
  /** VAPID contact the push services can reach the operator at: a mailto: or https: URL. */
  VAPID_SUBJECT: z
    .string()
    .trim()
    .optional()
    .refine((v) => !v || /^(mailto:\S+@\S+|https:\/\/\S+)$/.test(v), "a mailto: or https: URL"),
  /** Seconds a push service keeps a notification for a device that is offline. */
  PUSH_TTL_SECONDS: z.coerce.number().int().min(0).max(2_419_200).default(86_400),
  /**
   * Hosts push subscription endpoints may point at (RelayBoss POSTs to them): comma-separated, "*.example.com" matches
   * subdomains, "*" allows any https host. Default: the browser push services of Google, Apple, Mozilla and Microsoft.
   */
  PUSH_ENDPOINT_ALLOWED_HOSTS: z
    .string()
    .default("fcm.googleapis.com,*.push.apple.com,updates.push.services.mozilla.com,*.notify.windows.com"),

  OIDC_ISSUER: z.string().optional(),
  OIDC_CLIENT_ID: z.string().optional(),
  OIDC_AUDIENCE: z.string().optional(),
  OIDC_SCOPES: z.string().default("openid profile email"),
  /** Claim holding group or role ids, e.g. "groups" or "roles". */
  OIDC_ADMIN_CLAIM: z.string().default("groups"),
  /** Value that must be present in OIDC_ADMIN_CLAIM. Empty = any signed-in user is an admin. */
  OIDC_ADMIN_VALUE: z.string().default(""),
  /** Local development only: skip admin authentication. */
  ADMIN_AUTH_DISABLED: bool.default(false),
  /** Longest lifetime an admin token (agents, scripts) may be given. */
  ADMIN_TOKEN_MAX_DAYS: z.coerce.number().int().positive().default(90),
  /**
   * Optional URL that receives operator alerts as JSON (provider balance low, credentials rejected, account
   * restricted). Alerts are also logged and sent to error tracking when it is configured.
   */
  ALERT_WEBHOOK_URL: z.url().optional(),
  /** Directory with the built admin UI; served at / when present. */
  ADMIN_STATIC_DIR: z.string().default("./public"),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`invalid configuration:\n${issues}`);
  }
  const c = parsed.data;
  const need = (cond: boolean, keys: (keyof Config)[]) => {
    if (!cond) return;
    const missing = keys.filter((k) => !c[k]);
    if (missing.length) throw new Error(`missing configuration: ${missing.join(", ")}`);
  };
  need(c.WHATSAPP_PROVIDER === "evolution", ["EVOLUTION_BASE_URL", "EVOLUTION_API_KEY", "EVOLUTION_INSTANCE"]);
  need(c.WHATSAPP_PROVIDER === "meta", ["META_ACCESS_TOKEN", "META_PHONE_NUMBER_ID", "META_APP_SECRET", "META_VERIFY_TOKEN"]);
  need(c.SMS_PROVIDER === "msgowl", ["MSGOWL_ACCESS_KEY", "MSGOWL_SENDER_ID"]);
  need(c.EMAIL_PROVIDER === "cloudflare", ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN", "EMAIL_FROM"]);
  need(c.EMAIL_PROVIDER === "cloudflare" && Boolean(c.CLOUDFLARE_EMAIL_EVENTS_QUEUE_ID), ["CLOUDFLARE_QUEUES_API_TOKEN"]);
  need(c.PUSH_PROVIDER === "webpush", ["VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "VAPID_SUBJECT"]);
  if (c.PUSH_PROVIDER === "webpush") {
    const problem = vapidKeyProblem(c.VAPID_PUBLIC_KEY!, c.VAPID_PRIVATE_KEY!);
    if (problem) throw new Error(`invalid configuration:
  ${problem}`);
  }
  need(!c.ADMIN_AUTH_DISABLED, ["OIDC_ISSUER", "OIDC_CLIENT_ID"]);
  parseFxRates(c.COST_FX_RATES);
  const branding = DEPRECATED_EMAIL_BRAND.filter((k) => env[k]?.trim());
  if (branding.length) {
    console.warn(
      `${branding.join(", ")} ${branding.length > 1 ? "are" : "is"} no longer used and ignored: RelayBoss adds no email ` +
        "branding. Apps send their own header/footer (content.email.layout) or an admin sets an app default.",
    );
  }
  return c;
}

/** Removed: RelayBoss relays and does not brand email. Still accepted (ignored, with a warning) so old configs start. */
export const DEPRECATED_EMAIL_BRAND = ["EMAIL_BRAND_NAME", "EMAIL_BRAND_LOGO_URL", "EMAIL_BRAND_ACCENT", "EMAIL_BRAND_FOOTER"] as const;

/** "USD=15.42, EUR=16.6" -> { USD: 15.42, EUR: 16.6 } (display-currency units per 1 unit). Throws on bad input. */
export function parseFxRates(value: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const part of value.split(",").map((p) => p.trim()).filter(Boolean)) {
    const m = /^([A-Za-z]{3})\s*=\s*([0-9]*\.?[0-9]+)$/.exec(part);
    if (!m || !(Number(m[2]) > 0)) throw new Error(`invalid configuration:\n  COST_FX_RATES: "${part}" is not CUR=rate (e.g. USD=15.42)`);
    out[m[1]!.toUpperCase()] = Number(m[2]);
  }
  return out;
}
