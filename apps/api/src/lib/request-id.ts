import type { MiddlewareHandler } from "hono";
import { randomUUID } from "node:crypto";

declare module "hono" {
  interface ContextVariableMap {
    requestId: string;
  }
}

const SAFE_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/** Accept a caller's X-Request-Id when it is a safe token, else make one. */
export function pickRequestId(incoming: string | undefined | null): string {
  const v = incoming?.trim();
  return v && SAFE_ID.test(v) ? v : `req_${randomUUID()}`;
}

/** Every response carries X-Request-Id (the caller's, or a new one); errors repeat it as `request_id`. */
export function requestId(): MiddlewareHandler {
  return async (c, next) => {
    const id = pickRequestId(c.req.header("x-request-id"));
    c.set("requestId", id);
    c.header("x-request-id", id);
    await next();
    if (c.res.headers.get("x-request-id") === id) return;
    try {
      c.res.headers.set("x-request-id", id);
    } catch {
      // Immutable headers (a proxied Response): copy it.
      c.res = new Response(c.res.body, c.res);
      c.res.headers.set("x-request-id", id);
    }
  };
}
