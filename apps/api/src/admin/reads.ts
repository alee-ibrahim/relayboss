import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { Deps } from "../deps";
import type { AdminEnv } from "../lib/auth";
import { ApiError } from "../lib/errors";
import { problemResponse } from "../lib/problem-schema";
import { zodHook } from "../lib/validate";
import { getBreakdown, getChannelStats, getVolume } from "../services/analytics";
import { getMessageLogDetail, listMessages } from "../services/message-log";
import {
  AnalyticsQuery,
  BreakdownSchema,
  ChannelStatsSchema,
  MessageDetailSchema,
  MessageListQuery,
  MessageListSchema,
  VolumeSchema,
} from "./schemas";

const json = <T extends z.ZodType>(schema: T, description: string) => ({ description, content: { "application/json": { schema } } });

const errors = {
  400: problemResponse("Invalid request", [["validation_failed", "query.limit: Must be at most 100."]]),
  401: problemResponse("Not signed in, or an invalid admin token", [["unauthorized", "invalid, revoked or expired admin token"]]),
  403: problemResponse("The admin token lacks admin:read", [["insufficient_scope", "This key or token lacks the \"admin:read\" scope.", { required_scope: "admin:read" }]]),
};

const security = [{ adminToken: [] }];

const listRoute = createRoute({
  method: "get",
  path: "/messages",
  tags: ["admin"],
  summary: "Message log (newest first, cursor-paged)",
  security,
  request: { query: MessageListQuery },
  responses: { 200: json(MessageListSchema, "A page of messages"), ...errors },
});

const detailRoute = createRoute({
  method: "get",
  path: "/messages/{id}",
  tags: ["admin"],
  summary: "One message: deliveries, content as sent, status history, request metadata",
  security,
  request: { params: z.object({ id: z.uuid() }) },
  responses: { 200: json(MessageDetailSchema, "The message"), ...errors, 404: problemResponse("Not found", [["not_found", "message not found"]]) },
});

const volumeRoute = createRoute({
  method: "get",
  path: "/analytics/volume",
  tags: ["admin"],
  summary: "Deliveries over time, by channel",
  security,
  request: { query: AnalyticsQuery },
  responses: { 200: json(VolumeSchema, "Time series"), ...errors },
});

const channelsRoute = createRoute({
  method: "get",
  path: "/analytics/channels",
  tags: ["admin"],
  summary: "Delivery, failure and WhatsApp-to-SMS fallback rates and time to deliver, per channel",
  security,
  request: { query: AnalyticsQuery },
  responses: { 200: json(ChannelStatsSchema, "Per-channel statistics"), ...errors },
});

const breakdownRoute = createRoute({
  method: "get",
  path: "/analytics/breakdown",
  tags: ["admin"],
  summary: "Message totals, top apps and templates, failures by reason",
  security,
  request: { query: AnalyticsQuery },
  responses: { 200: json(BreakdownSchema, "Breakdown"), ...errors },
});

/**
 * Read-only admin endpoints (message log and analytics), documented in /openapi.json under "admin".
 * Mounted inside adminRoutes, so they share its authentication: a signed-in admin or an admin token with admin:read.
 */
export function adminReadRoutes(deps: Deps) {
  const app = new OpenAPIHono<AdminEnv>({
    defaultHook: zodHook,
  });
  app.openAPIRegistry.registerComponent("securitySchemes", "adminToken", {
    type: "http",
    scheme: "bearer",
    description: "Admin token (rba_...) with admin:read, or an OIDC access token of a signed-in administrator. Base path /admin/api.",
  });

  return app
    .openapi(listRoute, async (c) => c.json(await listMessages(deps, c.req.valid("query")), 200))
    .openapi(detailRoute, async (c) => {
      const detail = await getMessageLogDetail(deps, c.req.valid("param").id);
      if (!detail) throw new ApiError(404, "not_found", "message not found");
      return c.json(detail, 200);
    })
    .openapi(volumeRoute, async (c) => c.json(await getVolume(deps, c.req.valid("query")), 200))
    .openapi(channelsRoute, async (c) => c.json(await getChannelStats(deps, c.req.valid("query")), 200))
    .openapi(breakdownRoute, async (c) => c.json(await getBreakdown(deps, c.req.valid("query")), 200));
}
