import { Scalar } from "@scalar/hono-api-reference";
import * as Sentry from "@sentry/node";
import { OpenAPIHono } from "@hono/zod-openapi";
import { serveStatic } from "@hono/node-server/serve-static";
import { HTTPException } from "hono/http-exception";
import { secureHeaders } from "hono/secure-headers";
import { existsSync } from "node:fs";
import { adminRoutes } from "./admin/routes";
import type { Deps } from "./deps";
import { API_REFERENCE_CONFIG } from "./lib/api-reference";
import { ApiError, problemResponse, type ApiErrorCode } from "./lib/errors";
import { requestId } from "./lib/request-id";
import { mcpHandler } from "./mcp/server";
import { publicRoutes } from "./routes/public";
import { OPENAPI_INFO, v1Routes } from "./routes/v1";

/** Postgres / network errors that mean "try again shortly" rather than a bug. */
const UNAVAILABLE_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "57P01", "57P03", "53300", "08000", "08001", "08006"]);

function isUnavailable(err: unknown): boolean {
  let e: unknown = err;
  for (let i = 0; i < 3 && e && typeof e === "object"; i++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string" && UNAVAILABLE_CODES.has(code)) return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}

const HTTP_CODES: Partial<Record<number, ApiErrorCode>> = {
  400: "invalid_request",
  401: "unauthorized",
  403: "forbidden",
  404: "not_found",
  413: "payload_too_large",
  415: "unsupported_media_type",
  429: "rate_limited",
  503: "service_unavailable",
};

/** Turn any thrown error into an ApiError (problem details). */
export function toApiError(err: unknown): ApiError {
  if (err instanceof ApiError) return err;
  if (err instanceof HTTPException) {
    if (err.status === 400 && /json/i.test(err.message)) {
      return new ApiError(400, "malformed_json", "The request body is not valid JSON.");
    }
    const code = HTTP_CODES[err.status] ?? (err.status >= 500 ? "internal_error" : "invalid_request");
    const status = (code === "internal_error" ? 500 : err.status) as ApiError["status"];
    return new ApiError(status, code, err.message || "Request refused.");
  }
  if (isUnavailable(err)) {
    return new ApiError(503, "service_unavailable", "RelayBoss cannot reach its database right now.", undefined, { "retry-after": "5" });
  }
  return new ApiError(500, "internal_error", "Something went wrong inside RelayBoss.");
}

export function createApp(deps: Deps) {
  const app = new OpenAPIHono();
  app.use(requestId());
  app.use(secureHeaders());

  app.onError((err, c) => {
    const apiErr = toApiError(err);
    if (apiErr.status >= 500 && !(err instanceof ApiError)) {
      console.error(err);
      Sentry.captureException(err, { tags: { route: c.req.routePath, request_id: c.get("requestId") } });
    }
    // Keep headers already set by middleware (request id, rate limits).
    const headers: Record<string, string> = {};
    c.res.headers.forEach((v, k) => {
      if (k === "x-request-id" || k.startsWith("ratelimit-")) headers[k] = v;
    });
    return problemResponse(apiErr, c.get("requestId") ?? null, headers);
  });
  app.notFound((c) =>
    problemResponse(new ApiError(404, "not_found", `No route for ${c.req.method} ${c.req.path}.`), c.get("requestId") ?? null, {
      "x-request-id": c.get("requestId") ?? "",
    }),
  );

  app.get("/healthz", (c) => c.text("ok"));
  app.route("/", v1Routes(deps));
  app.route("/", publicRoutes(deps));

  app.doc31("/openapi.json", OPENAPI_INFO);
  // API reference (Scalar) with code samples for every operation.
  app.get("/docs", Scalar({ ...API_REFERENCE_CONFIG, url: "/openapi.json" }));

  // Public settings the admin UI needs before sign-in.
  app.get("/admin/config", (c) =>
    c.json({
      authDisabled: deps.config.ADMIN_AUTH_DISABLED,
      issuer: deps.config.OIDC_ISSUER ?? null,
      clientId: deps.config.OIDC_CLIENT_ID ?? null,
      scopes: deps.config.OIDC_SCOPES,
    }),
  );
  app.route("/admin/api", adminRoutes(deps));

  // MCP (Streamable HTTP) for AI agents, authenticated with admin tokens.
  const mcp = mcpHandler(deps);
  app.on(["GET", "POST", "DELETE"], "/mcp", (c) => mcp(c.req.raw));

  const staticDir = deps.config.ADMIN_STATIC_DIR;
  if (existsSync(staticDir)) {
    app.use("/assets/*", serveStatic({ root: staticDir }));
    // Single-page app: unknown non-API paths get index.html.
    app.get("*", serveStatic({ root: staticDir, path: "index.html" }));
  }
  return app;
}
