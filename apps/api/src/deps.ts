import {
  CloudflareEmailProvider,
  CloudflareQueueConsumer,
  EvolutionProvider,
  MetaProvider,
  MsgOwlProvider,
  WebPushProvider,
  type EmailProvider,
  type PushProvider,
  type SmsProvider,
  type WhatsAppProvider,
} from "@relayboss/providers";
import type { Config } from "./config";
import type { Db } from "./db/client";
import type { RateLimiter } from "./lib/rate-limit";
import type { BlobStore } from "./lib/storage";

export interface Providers {
  whatsapp?: WhatsAppProvider;
  sms?: SmsProvider;
  email?: EmailProvider;
  /** Web Push (PUSH_PROVIDER=webpush). */
  push?: PushProvider;
  /** Set when WHATSAPP_PROVIDER=meta; used by the public webhook route. */
  meta?: MetaProvider;
  /** Set when WHATSAPP_PROVIDER=evolution; used by the internal webhook route. */
  evolution?: EvolutionProvider;
  /** Cloudflare Queue with Email Sending delivery events (when CLOUDFLARE_EMAIL_EVENTS_QUEUE_ID is set). */
  emailEvents?: CloudflareQueueConsumer;
}

/** The subset of pg-boss the app uses; lets tests pass a stub. */
export interface JobQueue {
  send(name: string, data: object, options?: { startAfter?: number | Date; singletonKey?: string }): Promise<string | null>;
}

export interface Deps {
  config: Config;
  db: Db;
  store: BlobStore;
  queue: JobQueue;
  providers: Providers;
  /** Per-app API rate limits. */
  apiLimiter: RateLimiter;
  /** Outgoing SMS throttle (provider limit). */
  smsLimiter: RateLimiter;
}

export function createProviders(c: Config): Providers {
  const p: Providers = {};
  if (c.WHATSAPP_PROVIDER === "evolution") {
    p.evolution = new EvolutionProvider({
      baseUrl: c.EVOLUTION_BASE_URL!,
      apiKey: c.EVOLUTION_API_KEY!,
      instance: c.EVOLUTION_INSTANCE!,
    });
    p.whatsapp = p.evolution;
  } else if (c.WHATSAPP_PROVIDER === "meta") {
    p.meta = new MetaProvider({
      accessToken: c.META_ACCESS_TOKEN!,
      phoneNumberId: c.META_PHONE_NUMBER_ID!,
      apiVersion: c.META_API_VERSION,
      appSecret: c.META_APP_SECRET,
    });
    p.whatsapp = p.meta;
  }
  if (c.SMS_PROVIDER === "msgowl") {
    p.sms = new MsgOwlProvider({ accessKey: c.MSGOWL_ACCESS_KEY!, senderId: c.MSGOWL_SENDER_ID!, baseUrl: c.MSGOWL_BASE_URL });
  }
  if (c.EMAIL_PROVIDER === "cloudflare") {
    p.email = new CloudflareEmailProvider({ accountId: c.CLOUDFLARE_ACCOUNT_ID!, apiToken: c.CLOUDFLARE_API_TOKEN! });
    if (c.CLOUDFLARE_EMAIL_EVENTS_QUEUE_ID && c.CLOUDFLARE_QUEUES_API_TOKEN) {
      p.emailEvents = new CloudflareQueueConsumer({
        accountId: c.CLOUDFLARE_ACCOUNT_ID!,
        queueId: c.CLOUDFLARE_EMAIL_EVENTS_QUEUE_ID,
        apiToken: c.CLOUDFLARE_QUEUES_API_TOKEN,
      });
    }
  }
  if (c.PUSH_PROVIDER === "webpush") {
    p.push = new WebPushProvider({
      publicKey: c.VAPID_PUBLIC_KEY!,
      privateKey: c.VAPID_PRIVATE_KEY!,
      subject: c.VAPID_SUBJECT!,
      ttlSeconds: c.PUSH_TTL_SECONDS,
    });
  }
  return p;
}
