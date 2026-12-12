import { ApiError } from "./errors";

/** Scopes an app API key can carry. */
/** opt-outs:read / opt-outs:write = the app's own recipient opt-outs (/v1/opt-outs). */
export const API_KEY_SCOPES = ["messages:send", "messages:read", "attachments:write", "opt-outs:read", "opt-outs:write"] as const;
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

/**
 * Scopes an admin token (AI agents, scripts) can carry.
 * admin:read  = message log, delivery status, analytics and costs, apps and senders, opt-outs, audit log.
 * admin:write = edit senders, add/remove opt-outs, send test messages, change cost rates, recalculate costs.
 * Creating API keys, apps or admin tokens always needs a signed-in admin.
 */
export const ADMIN_SCOPES = ["admin:read", "admin:write"] as const;
export type AdminScope = (typeof ADMIN_SCOPES)[number];

export function hasScope(granted: readonly string[], scope: string): boolean {
  return granted.includes(scope);
}

export function assertScope(granted: readonly string[], scope: string): void {
  if (!hasScope(granted, scope)) throw new ApiError(403, "insufficient_scope", `This key or token lacks the "${scope}" scope.`, { required_scope: scope });
}

/** Admin API: reads need admin:read, everything else admin:write. */
export function adminScopeFor(method: string): AdminScope {
  return method === "GET" || method === "HEAD" ? "admin:read" : "admin:write";
}
