import type { FetchLike } from "../src/types";

export interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

type Reply = { status?: number; body?: unknown; headers?: Record<string, string> } | Error;

/** A fetch stub that answers with queued replies and records every request. */
export function mockFetch(...replies: Reply[]) {
  const calls: RecordedCall[] = [];
  const fn: FetchLike = async (input, init) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k] = v;
    });
    let body: unknown = init?.body;
    if (typeof body === "string") {
      try {
        body = JSON.parse(body);
      } catch {
        // keep the raw string
      }
    }
    calls.push({ url: String(input), method: init?.method ?? "GET", headers, body });
    const reply = replies.shift();
    if (!reply) throw new Error(`unexpected request ${String(input)}`);
    if (reply instanceof Error) throw reply;
    const status = reply.status ?? 200;
    // 101/204/205/304 must have a null body, or the Response constructor throws (which would look like a network error).
    const nullBody = [101, 204, 205, 304].includes(status);
    const payload =
      nullBody || reply.body === undefined ? null : typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body);
    return new Response(payload, { status, headers: reply.headers });
  };
  return { fetch: fn, calls };
}
