import type { Config } from "./config";
import type { Db } from "./db/client";
import type { Deps, JobQueue } from "./deps";
import { RateLimiter } from "./lib/rate-limit";
import { MemoryBlobStore } from "./lib/storage";

/** Dependencies for code paths that never touch the database (OpenAPI export, tests). */
export function testDeps(overrides: Partial<Deps> = {}): Deps {
  const config: Config = {
    PORT: 8080,
    PUBLIC_BASE_URL: "https://relay.example.com",
    DATABASE_URL: "postgres://unused",
    SIGNING_SECRET: "test-secret-test-secret-test-secret!",
    LOG_LEVEL: "info",
    DEFAULT_COUNTRY_CODE: "960",
    LOCAL_NUMBER_LENGTH: 7,
    WHATSAPP_LOOKUP_TTL_DAYS: 30,
    SMS_FALLBACK_MINUTES: 10,
    SMS_MAX_SEGMENTS: 3,
    DOWNLOAD_LINK_DAYS: 7,
    ATTACHMENT_RETENTION_DAYS: 30,
    MESSAGE_CONTENT_RETENTION_DAYS: 90,
    MESSAGE_CONTENT_REDACT: false,
    ATTACHMENT_MAX_BYTES: 25 * 1024 * 1024,
    ATTACHMENT_URL_ALLOWED_HOSTS: "",
    S3_REGION: "us-east-1",
    S3_BUCKET: "relayboss",
    S3_ACCESS_KEY_ID: "",
    S3_SECRET_ACCESS_KEY: "",
    S3_FORCE_PATH_STYLE: true,
    WHATSAPP_PROVIDER: "none",
    META_API_VERSION: "v25.0",
    SMS_PROVIDER: "none",
    MSGOWL_BASE_URL: "https://rest.msgowl.com",
    MSGOWL_SENDS_PER_MINUTE: 45,
    MSGOWL_BALANCE_UNIT: "credits",
    SMS_BALANCE_ALERT_BELOW: 0,
    SMS_BALANCE_ALERT_DAYS: 14,
    COST_DISPLAY_CURRENCY: "MVR",
    COST_FX_RATES: "USD=15.42",
    COST_SMS_PER_SEGMENT: 0.2,
    COST_SMS_CURRENCY: "MVR",
    COST_WHATSAPP_EVOLUTION_PER_MESSAGE: 0,
    COST_WHATSAPP_EVOLUTION_CURRENCY: "USD",
    COST_META_MARKETING: 0,
    COST_META_UTILITY: 0,
    COST_META_AUTHENTICATION: 0,
    COST_META_SERVICE: 0,
    COST_META_CURRENCY: "USD",
    COST_EMAIL_PER_1000: 0.35,
    COST_EMAIL_FREE_PER_MONTH: 3000,
    COST_EMAIL_CURRENCY: "USD",
    EMAIL_PROVIDER: "none",
    EMAIL_FROM: "RelayBoss <noreply@example.com>",
    EMAIL_ALLOWED_DOMAINS: "example.com,example.org",
    EMAIL_THAANA_FONT_CSS: "https://fonts.mv/css2?family=Faruma&display=swap&subset=thaana",
    PUSH_PROVIDER: "none",
    PUSH_TTL_SECONDS: 86_400,
    PUSH_ENDPOINT_ALLOWED_HOSTS: "fcm.googleapis.com,*.push.apple.com,updates.push.services.mozilla.com,*.notify.windows.com",
    ADMIN_TOKEN_MAX_DAYS: 90,
    OIDC_SCOPES: "openid profile email",
    OIDC_ADMIN_CLAIM: "groups",
    OIDC_ADMIN_VALUE: "",
    ADMIN_AUTH_DISABLED: true,
    ADMIN_STATIC_DIR: "./does-not-exist",
  };
  const queue: JobQueue = { send: async () => null };
  return {
    config,
    db: new Proxy({} as Db, {
      get() {
        throw new Error("database not available in this context");
      },
    }),
    store: new MemoryBlobStore(),
    queue,
    providers: {},
    apiLimiter: new RateLimiter(),
    smsLimiter: new RateLimiter(),
    ...overrides,
  };
}
