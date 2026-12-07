import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** A new app API key: "rb_<app>_<random>". Only its hash is stored. */
export function generateApiKey(appId: string): { key: string; prefix: string; hash: string } {
  const key = `rb_${appId}_${randomBytes(24).toString("base64url")}`;
  return { key, prefix: key.slice(0, appId.length + 8), hash: sha256Hex(key) };
}

export const ADMIN_TOKEN_PREFIX = "rba_";

/** A new admin token for agents and scripts: "rba_<random>". Only its hash is stored. */
export function generateAdminToken(): { token: string; prefix: string; hash: string } {
  const token = `${ADMIN_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
  return { token, prefix: token.slice(0, 12), hash: sha256Hex(token) };
}

function hmac(secret: string, data: string): Buffer {
  return createHmac("sha256", secret).update(data).digest();
}

/** Signed, expiring token for the public attachment download route. */
export function signDownloadToken(secret: string, attachmentId: string, expiresAt: Date): string {
  const payload = `${attachmentId}.${Math.floor(expiresAt.getTime() / 1000)}`;
  return `${Buffer.from(payload).toString("base64url")}.${hmac(secret, `dl:${payload}`).toString("base64url")}`;
}

export function verifyDownloadToken(secret: string, token: string, now = new Date()): string | null {
  const [p, s] = token.split(".");
  if (!p || !s) return null;
  const payload = Buffer.from(p, "base64url").toString();
  const expected = hmac(secret, `dl:${payload}`);
  const given = Buffer.from(s, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  const dot = payload.lastIndexOf(".");
  const id = payload.slice(0, dot);
  const exp = Number(payload.slice(dot + 1));
  if (!id || !Number.isFinite(exp) || exp * 1000 < now.getTime()) return null;
  return id;
}

/** Signature header for outgoing app status webhooks: "t=<unix>,v1=<hex hmac of `${t}.${body}`>". */
export function signWebhook(secret: string, body: string, now = new Date()): string {
  const t = Math.floor(now.getTime() / 1000);
  return `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
}

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
