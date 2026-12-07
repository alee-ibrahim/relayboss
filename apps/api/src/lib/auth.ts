import { and, eq, isNull } from "drizzle-orm";
import type { MiddlewareHandler } from "hono";
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import type { Config } from "../config";
import { apiKeys, apps } from "../db/schema";
import type { Deps } from "../deps";
import type { AppRow } from "../services/messages";
import { sha256Hex } from "./crypto";
import { ApiError } from "./errors";

export type AppEnv = { Variables: { app: AppRow } };
export type AdminEnv = { Variables: { admin: { sub: string; name?: string } } };

function bearer(header: string | undefined): string | null {
  const m = header?.match(/^Bearer\s+(.+)$/i);
  return m?.[1]?.trim() ?? null;
}

/** App API keys: `Authorization: Bearer rb_<app>_<secret>`. Also applies the app's rate limit. */
export function appAuth(deps: Pick<Deps, "db" | "apiLimiter">): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const key = bearer(c.req.header("authorization"));
    if (!key) throw new ApiError(401, "unauthorized", "missing API key");
    const [row] = await deps.db
      .select({ app: apps, keyId: apiKeys.id, lastUsedAt: apiKeys.lastUsedAt })
      .from(apiKeys)
      .innerJoin(apps, eq(apps.id, apiKeys.appId))
      .where(and(eq(apiKeys.keyHash, sha256Hex(key)), isNull(apiKeys.revokedAt)));
    if (!row || row.app.disabled) throw new ApiError(401, "unauthorized", "invalid API key");

    const wait = deps.apiLimiter.hit(row.app.id, row.app.rateLimitPerMinute);
    if (wait > 0) {
      throw new ApiError(429, "rate_limited", "rate limit exceeded", undefined, { "retry-after": String(wait) });
    }
    // Record use at most once a minute per key.
    if (!row.lastUsedAt || Date.now() - row.lastUsedAt.getTime() > 60_000) {
      void deps.db.update(apiKeys).set({ lastUsedAt: new Date() }).where(eq(apiKeys.id, row.keyId)).catch(() => {});
    }
    c.set("app", row.app);
    await next();
  };
}

/** Verifies OIDC access tokens (any provider with discovery + JWKS: Entra ID, Keycloak, Authentik, ...). */
export class OidcVerifier {
  private jwks?: ReturnType<typeof createRemoteJWKSet>;
  private issuer?: string;

  constructor(private readonly config: Config) {}

  private async init() {
    if (this.jwks) return;
    const base = this.config.OIDC_ISSUER!.replace(/\/+$/, "");
    const res = await fetch(`${base}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new ApiError(503, "oidc_unavailable", "OIDC discovery failed");
    const doc = (await res.json()) as { issuer: string; jwks_uri: string };
    this.issuer = doc.issuer;
    this.jwks = createRemoteJWKSet(new URL(doc.jwks_uri));
  }

  async verify(token: string): Promise<JWTPayload> {
    await this.init();
    const { payload } = await jwtVerify(token, this.jwks!, {
      issuer: this.issuer,
      audience: this.config.OIDC_AUDIENCE || this.config.OIDC_CLIENT_ID,
    });
    return payload;
  }
}

export function hasAdminClaim(payload: JWTPayload, claim: string, value: string): boolean {
  if (!value) return true;
  const v = payload[claim];
  return Array.isArray(v) ? v.map(String).includes(value) : v === value;
}

export function adminAuth(config: Config): MiddlewareHandler<AdminEnv> {
  const verifier = new OidcVerifier(config);
  return async (c, next) => {
    if (config.ADMIN_AUTH_DISABLED) {
      c.set("admin", { sub: "dev", name: "Local development" });
      return next();
    }
    const token = bearer(c.req.header("authorization"));
    if (!token) throw new ApiError(401, "unauthorized", "sign in required");
    let payload: JWTPayload;
    try {
      payload = await verifier.verify(token);
    } catch (err) {
      if (err instanceof ApiError) throw err;
      throw new ApiError(401, "unauthorized", "invalid or expired token");
    }
    if (!hasAdminClaim(payload, config.OIDC_ADMIN_CLAIM, config.OIDC_ADMIN_VALUE)) {
      throw new ApiError(403, "forbidden", "not an administrator");
    }
    c.set("admin", { sub: String(payload.sub), name: typeof payload.name === "string" ? payload.name : undefined });
    await next();
  };
}
