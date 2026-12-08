import { EvolutionProvider } from "@relayboss/providers";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import type { Db } from "../src/db/client";
import { alertConnection } from "../src/lib/alerts";
import {
  connectionAlert,
  connectionTransition,
  pollWhatsappConnections,
  recordConnectionState,
  whatsappInstanceFor,
  type ConnectionRow,
} from "../src/services/whatsapp-connection";
import { testDeps } from "../src/test-deps";

/** Drizzle stand-in: selects resolve to queued results, updates return the row they set, transactions run inline. */
function fakeDb(selects: unknown[][] = []) {
  const updates: Record<string, unknown>[] = [];
  const inserts: unknown[] = [];
  const chain = (result: () => unknown): unknown => {
    const p: unknown = new Proxy(function () {}, {
      get(_t, prop) {
        if (prop === "then") return (ok: (v: unknown) => unknown, fail: (e: unknown) => unknown) => Promise.resolve(result()).then(ok, fail);
        return () => p;
      },
    });
    return p;
  };
  const db = {
    select: () => {
      const next = selects.shift() ?? [];
      return chain(() => next);
    },
    insert: () => ({
      values: (v: unknown) => {
        inserts.push(v);
        return chain(() => []);
      },
    }),
    update: () => ({
      set: (v: Record<string, unknown>) => {
        updates.push(v);
        return chain(() => [{ ...row(), ...v }]);
      },
    }),
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
  };
  return { db: db as unknown as Db, updates, inserts };
}

const t0 = new Date("2026-12-08T09:00:00Z");
const t1 = new Date("2026-12-08T09:30:00Z");

const row = (over: Partial<ConnectionRow> = {}): ConnectionRow => ({
  instance: "main",
  provider: "evolution",
  state: "open",
  reason: null,
  statusReason: null,
  source: "webhook",
  changedAt: t0,
  checkedAt: t0,
  downSince: null,
  alertedAt: null,
  ...over,
});

function alertSink() {
  const calls: Record<string, unknown>[] = [];
  const fetchFn = (async (_url: string, init: RequestInit) => {
    calls.push(JSON.parse(String(init.body)));
    return new Response("ok");
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

const evolution = (fetchFn: typeof fetch) =>
  new EvolutionProvider({ baseUrl: "http://evolution.test", apiKey: "k", instance: "main", fetch: fetchFn });

describe("connection incidents", () => {
  it("starts an incident on close, keeps it through connecting and ends it on open", () => {
    expect(connectionTransition(null, "open", t0)).toEqual({ downSince: null, notice: null });
    expect(connectionTransition(null, "close", t0)).toEqual({ downSince: t0, notice: "disconnected" });
    expect(connectionTransition({ downSince: t0 }, "close", t1)).toEqual({ downSince: t0, notice: null });
    expect(connectionTransition({ downSince: t0 }, "connecting", t1)).toEqual({ downSince: t0, notice: null });
    expect(connectionTransition({ downSince: null }, "connecting", t1)).toEqual({ downSince: null, notice: null });
    expect(connectionTransition({ downSince: t0 }, "open", t1)).toEqual({ downSince: null, notice: "reconnected" });
  });

  it("builds disconnected and reconnected alerts", () => {
    const obs = { instance: "main", provider: "evolution", state: "close" as const };
    expect(connectionAlert("disconnected", obs, { reason: "logged_out", statusReason: 401 }, t0, t0)).toEqual({
      type: "whatsapp.disconnected",
      provider: "evolution",
      instance: "main",
      state: "close",
      reason: "logged_out",
      status_reason: 401,
      down_since: t0.toISOString(),
      down_for_seconds: null,
      at: t0.toISOString(),
    });
    expect(connectionAlert("reconnected", { ...obs, state: "open" }, { reason: null, statusReason: null }, t0, t1)).toMatchObject({
      type: "whatsapp.reconnected",
      reason: null,
      down_for_seconds: 1800,
    });
  });

  it("posts connection alerts to ALERT_WEBHOOK_URL", async () => {
    const { calls, fetchFn } = alertSink();
    const alert = connectionAlert("reconnected", { instance: "main", provider: "evolution", state: "open" }, { reason: null, statusReason: null }, t0, t1);
    await alertConnection({ ALERT_WEBHOOK_URL: "https://alerts.example.com/hook" }, alert, fetchFn);
    await alertConnection({}, alert, fetchFn);
    expect(calls).toEqual([alert]);
  });
});

describe("recordConnectionState", () => {
  const config = { ...testDeps().config, ALERT_WEBHOOK_URL: "https://alerts.example.com/hook" };

  it("alerts once when an instance goes down", async () => {
    const { calls, fetchFn } = alertSink();
    const { db, updates } = fakeDb([[row()]]);
    await recordConnectionState(
      { db, config },
      { instance: "main", provider: "evolution", state: "close", reason: "logged_out", statusReason: 401, source: "webhook", at: t1 },
      fetchFn,
    );
    expect(updates[0]).toMatchObject({ state: "close", reason: "logged_out", statusReason: 401, downSince: t1, alertedAt: t1, changedAt: t1 });
    expect(calls).toEqual([expect.objectContaining({ type: "whatsapp.disconnected", instance: "main", reason: "logged_out", down_since: t1.toISOString() })]);

    // Still down: no second alert, incident start and reason kept.
    const again = fakeDb([[row({ state: "close", reason: "logged_out", statusReason: 401, downSince: t1, alertedAt: t1 })]]);
    await recordConnectionState({ db: again.db, config }, { instance: "main", provider: "evolution", state: "close", source: "poll" }, fetchFn);
    expect(again.updates[0]).toMatchObject({ downSince: t1, alertedAt: t1, reason: "logged_out", statusReason: 401 });
    expect(again.updates[0]).not.toHaveProperty("changedAt");
    expect(calls).toHaveLength(1);
  });

  it("sends a reconnected notice when the incident ends", async () => {
    const { calls, fetchFn } = alertSink();
    const { db, updates } = fakeDb([[row({ state: "connecting", downSince: t0, alertedAt: t0, reason: "connection_closed" })]]);
    await recordConnectionState({ db, config }, { instance: "main", provider: "evolution", state: "open", source: "webhook", at: t1 }, fetchFn);
    expect(updates[0]).toMatchObject({ state: "open", reason: null, downSince: null, alertedAt: null });
    expect(calls).toEqual([expect.objectContaining({ type: "whatsapp.reconnected", down_since: t0.toISOString(), down_for_seconds: 1800 })]);
  });
});

describe("Evolution CONNECTION_UPDATE webhook", () => {
  const config = { ...testDeps().config, WHATSAPP_PROVIDER: "evolution" as const, EVOLUTION_WEBHOOK_TOKEN: "tok", EVOLUTION_INSTANCE: "main" };

  it("needs the token and records the state", async () => {
    const evo = evolution((async () => new Response("{}")) as unknown as typeof fetch);
    const { db, updates } = fakeDb([[row({ downSince: t0 })]]);
    const app = createApp(testDeps({ db, config, providers: { evolution: evo, whatsapp: evo } }));
    const body = JSON.stringify({ event: "connection.update", instance: "main", data: { instance: "main", state: "open", statusReason: 200 } });
    const headers = { "content-type": "application/json" };
    expect((await app.request("/webhooks/evolution?token=nope", { method: "POST", body, headers })).status).toBe(403);
    const res = await app.request("/webhooks/evolution?token=tok", { method: "POST", body, headers });
    expect(res.status).toBe(200);
    expect(updates[0]).toMatchObject({ state: "open", source: "webhook", downSince: null });
  });
});

describe("connection poll", () => {
  it("checks the configured instance, app senders and known instances; skips unreachable ones", async () => {
    const urls: string[] = [];
    const evo = evolution((async (url: string) => {
      urls.push(url);
      if (url.endsWith("/hr")) return new Response("boom", { status: 502 });
      return new Response(JSON.stringify({ instance: { state: "close" } }), { headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch);
    const { db, updates } = fakeDb([[{ s: "hr" }], [{ instance: "main" }, { instance: "old" }], [row()], [row({ instance: "old" })]]);
    const deps = testDeps({ db, providers: { evolution: evo, whatsapp: evo } });
    expect(await pollWhatsappConnections(deps)).toBe(2);
    expect(urls.map((u) => u.split("/").pop())).toEqual(["main", "hr", "old"]);
    expect(updates).toHaveLength(2);
    expect(updates[0]).toMatchObject({ state: "close", source: "poll" });
  });

  it("does nothing without Evolution", async () => {
    expect(await pollWhatsappConnections(testDeps())).toBe(0);
    expect(whatsappInstanceFor(testDeps(), { whatsapp: "hr" })).toBeNull();
  });

  it("uses the app's WhatsApp sender as the instance", () => {
    const evo = evolution(fetch);
    const deps = testDeps({ providers: { evolution: evo, whatsapp: evo } });
    expect(whatsappInstanceFor(deps, { whatsapp: "hr" })).toBe("hr");
    expect(whatsappInstanceFor(deps, {})).toBe("main");
  });
});
