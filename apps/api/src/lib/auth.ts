import type { Channel } from "@relayboss/shared";
import { and, eq, gt, isNull } from "drizzle-orm";
import type { MiddlewareHandler } from "hono";
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import type { Config } from "../config";
import { adminAudit, adminTokens, apiKeys, apps } from "../db/schema";
import type { Deps } from "../deps";
import type { AppRow } from "../services/messages";
import { ADMIN_TOKEN_PREFIX, sha256Hex } from "./crypto";
import { ApiError } from "./errors";
import { rateLimitHeaders } from "./rate-limit";
import { ADMIN_SCOPES, adminScopeFor, assertScope, type AdminScope, type ApiKeyScope } from "./scopes";

export interface ApiKeyInfo {
  id: string;
  scopes: string[];
  /** Null = every channel. */
  allowedChannels: Channel[] | null;
}

export type AppEnv = { Variables: { app: AppRow; apiKey: ApiKeyInfo } };

export interface AdminPrincipal {
  kind: "user" | "token";
  /** OIDC subject, or the admin token id. */
  sub: string;
  name?: string;
  scopes: AdminScope[];
}

/** `auditDetail`: what a route changed, added to its audit log entry (never secrets). */
export type AdminEnv = { Variables: { admin: AdminPrincipal; auditDetail?: Record<string, unknown> } };

export function bearer(header: string | undefined | null): string | null {
  const m = header?.match(/^Bearer\s+(.+)$/i);
  return m?.[1]?.trim() ?? null;
}

/** App API keys: `Authorization: Bearer rb_<app>_<secret>`. Also applies the app's rate limit. */
export function appAuth(deps: Pick<Deps, "db" | "apiLimiter">): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const key = bearer(c.req.header("authorization"));
    if (!key) {
      throw new ApiError(401, "unauthorized", "No API key: send it as `Authorization: Bearer rb_<app>_...`.", undefined, {
        "www-authenticate": 'Bearer realm="relayboss"',
      });
    }
    const [row] = await deps.db
      .select({
        app: apps,
        keyId: apiKeys.id,
        lastUsedAt: apiKeys.lastUsedAt,
        scopes: apiKeys.scopes,
        allowedChannels: apiKeys.allowedChannels,
      })
      .from(apiKeys)
      .innerJoin(apps, eq(apps.id, apiKeys.appId))
      .where(and(eq(apiKeys.keyHash, sha256Hex(key)), isNull(apiKeys.revokedAt)));
    if (!row) {
      throw new ApiError(401, "unauthorized", "The API key is unknown or has been revoked.", undefined, {
        "www-authenticate": 'Bearer realm="relayboss", error="invalid_token"',
      });
    }
    if (row.app.disabled) {
      throw new ApiError(401, "unauthorized", `App "${row.app.id}" is disabled.`, undefined, {
        "www-authenticate": 'Bearer realm="relayboss", error="invalid_token"',
      });
    }

    const rl = deps.apiLimiter.take(row.app.id, row.app.rateLimitPerMinute);
    const rlHeaders = rateLimitHeaders(rl);
    if (!rl.allowed) {
      throw new ApiError(
        429,
        "rate_limited",
        `App "${row.app.id}" may make ${rl.limit} requests per minute; try again in ${rl.reset} s.`,
        { retry_after: rl.reset },
        { ...rlHeaders, "retry-after": String(rl.reset) },
      );
    }
    for (const [k, v] of Object.entries(rlHeaders)) c.header(k, v);
    // Record use at most once a minute per key.
    if (!row.lastUsedAt || Date.now() - row.lastUsedAt.getTime() > 60_000) {
      void deps.db.update(apiKeys).set({ lastUsedAt: new Date() }).where(eq(apiKeys.id, row.keyId)).catch(() => {});
    }
    c.set("app", row.app);
    c.set("apiKey", {
      id: row.keyId,
      scopes: row.scopes,
      allowedChannels: row.allowedChannels?.length ? (row.allowedChannels as Channel[]) : null,
    });
    await next();
  };
}

/** Refuses (403) an app API key without `scope`. Mount before request validation so scope errors win over 400s. */
export function requireApiScope(scope: ApiKeyScope): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    assertScope(c.var.apiKey.scopes, scope);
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

export function isAdminToken(token: string): boolean {
  return token.startsWith(ADMIN_TOKEN_PREFIX);
}

/** Look up an admin token (hashed, not revoked, not expired). */
export async function verifyAdminToken(deps: Pick<Deps, "db">, token: string, now = new Date()): Promise<AdminPrincipal> {
  const [row] = await deps.db
    .select()
    .from(adminTokens)
    .where(and(eq(adminTokens.tokenHash, sha256Hex(token)), isNull(adminTokens.revokedAt), gt(adminTokens.expiresAt, now)));
  if (!row) throw new ApiError(401, "unauthorized", "invalid, revoked or expired admin token");
  if (!row.lastUsedAt || now.getTime() - row.lastUsedAt.getTime() > 60_000) {
    void deps.db.update(adminTokens).set({ lastUsedAt: now }).where(eq(adminTokens.id, row.id)).catch(() => {});
  }
  const scopes = row.scopes.filter((s): s is AdminScope => (ADMIN_SCOPES as readonly string[]).includes(s));
  return { kind: "token", sub: row.id, name: row.name, scopes };
}

/** Record an admin action. Never fails the request. */
export async function audit(
  deps: Pick<Deps, "db">,
  who: AdminPrincipal,
  action: string,
  extra: { target?: string; status?: number; detail?: Record<string, unknown> } = {},
) {
  try {
    await deps.db.insert(adminAudit).values({
      actorKind: who.kind,
      actorId: who.sub,
      actorName: who.name ?? null,
      action,
      target: extra.target ?? null,
      status: extra.status ?? null,
      detail: extra.detail ?? null,
    });
  } catch (err) {
    console.warn(`audit log write failed: ${(err as Error).message}`);
  }
}

/**
 * Admin API authentication: an OIDC access token from a signed-in admin (all admin scopes)
 * or an admin token (rba_...) with its own scopes. GET needs admin:read, other methods admin:write.
 * Every admin-token request and every change by a signed-in admin is written to the audit log.
 */
export function adminAuth(deps: Pick<Deps, "db" | "config">): MiddlewareHandler<AdminEnv> {
  const { config } = deps;
  const verifier = new OidcVerifier(config);
  return async (c, next) => {
    const token = bearer(c.req.header("authorization"));
    let who: AdminPrincipal;
    if (token && isAdminToken(token)) {
      who = await verifyAdminToken(deps, token);
    } else if (config.ADMIN_AUTH_DISABLED) {
      who = { kind: "user", sub: "dev", name: "Local development", scopes: [...ADMIN_SCOPES] };
    } else {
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
      who = {
        kind: "user",
        sub: String(payload.sub),
        name: typeof payload.name === "string" ? payload.name : undefined,
        scopes: [...ADMIN_SCOPES],
      };
    }
    assertScope(who.scopes, adminScopeFor(c.req.method));
    c.set("admin", who);
    await next();
    if (who.kind === "token" || c.req.method !== "GET") {
      await audit(deps, who, `${c.req.method} ${c.req.path}`, { target: c.req.path, status: c.res.status, detail: c.get("auditDetail") });
    }
  };
}

/** Routes only a signed-in admin may use (API keys, apps, admin tokens). */
export const userOnly: MiddlewareHandler<AdminEnv> = async (c, next) => {
  if (c.var.admin.kind !== "user") throw new ApiError(403, "forbidden", "only a signed-in administrator can do this");
  await next();
};
