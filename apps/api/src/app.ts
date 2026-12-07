import { swaggerUI } from "@hono/swagger-ui";
import * as Sentry from "@sentry/node";
import { OpenAPIHono } from "@hono/zod-openapi";
import { serveStatic } from "@hono/node-server/serve-static";
import { HTTPException } from "hono/http-exception";
import { secureHeaders } from "hono/secure-headers";
import { existsSync } from "node:fs";
import { adminRoutes } from "./admin/routes";
import type { Deps } from "./deps";
import { ApiError } from "./lib/errors";
import { mcpHandler } from "./mcp/server";
import { publicRoutes } from "./routes/public";
import { OPENAPI_INFO, v1Routes } from "./routes/v1";

export function createApp(deps: Deps) {
  const app = new OpenAPIHono();
  app.use(secureHeaders());

  app.onError((err, c) => {
    if (err instanceof ApiError) {
      return c.json(err.toJSON(), err.status, err.headers);
    }
    if (err instanceof HTTPException) return err.getResponse();
    console.error(err);
    Sentry.captureException(err, { tags: { route: c.req.routePath } });
    return c.json({ error: { code: "internal", message: "internal error" } }, 500);
  });
  app.notFound((c) => c.json({ error: { code: "not_found", message: "not found" } }, 404));

  app.get("/healthz", (c) => c.text("ok"));
  app.route("/", v1Routes(deps));
  app.route("/", publicRoutes(deps));

  app.doc31("/openapi.json", OPENAPI_INFO);
  app.get("/docs", swaggerUI({ url: "/openapi.json" }));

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
