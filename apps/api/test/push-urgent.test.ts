import type { PushMessage, PushProvider } from "@relayboss/providers";
import { describe, expect, it } from "vitest";
import type { Db } from "../src/db/client";
import type { JobQueue } from "../src/deps";
import { runDelivery, runPushRepeat } from "../src/jobs/deliver";
import { runUrgentPushes } from "../src/jobs/queue";
import { cleanContent, QUEUES } from "../src/services/messages";
import { collapses } from "../src/services/push";
import { testDeps } from "../src/test-deps";

const oid = "3f1c2b9e-0000-4000-8000-0000000000c1";
const GOOGLE = "https://fcm.googleapis.com/fcm/send/a";
const APPLE = "https://web.push.apple.com/b";

/** Drizzle stand-in: each call takes the next queued result, in order. */
function scriptDb(results: unknown[][]) {
  const writes: Array<{ op: string; payload: Record<string, unknown> }> = [];
  const chain = (result: unknown, op: string): unknown => {
    const p: unknown = new Proxy(function () {}, {
      get(_t, prop) {
        if (prop === "then")
          return (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) => Promise.resolve(result).then(ok, bad);
        if (prop === "values" || prop === "set")
          return (v: Record<string, unknown>) => {
            writes.push({ op, payload: v });
            return p;
          };
        return () => p;
      },
    });
    return p;
  };
  const next = (op: string) => () => chain(results.shift() ?? [], op);
  const db = { select: next("select"), insert: next("insert"), update: next("update"), delete: next("delete") };
  const tx = { ...db, transaction: (fn: (t: unknown) => unknown) => fn(db) };
  return { db: tx as unknown as Db, writes };
}

function setup(results: unknown[][], fail = false) {
  const sent: PushMessage[] = [];
  const push: PushProvider = {
    name: "webpush",
    publicKey: "BPUBLIC",
    async send(m) {
      if (fail) throw new Error("no answer");
      sent.push(m);
      return { status: "sent", providerMessageId: null, httpStatus: 201 };
    },
  };
  const jobs: Array<{ name: string; data: unknown; options?: { startAfter?: unknown } }> = [];
  const queue: JobQueue = {
    send: async (name, data, options) => {
      jobs.push({ name, data, options });
      return null;
    },
  };
  const s = scriptDb(results);
  return { deps: testDeps({ db: s.db, queue, providers: { push } }), sent, jobs, writes: s.writes };
}

const repeat = { every: 10, times: 3 };
const content = {
  text: "x",
  push: { title: "Someone is waiting", text: "x", tag: "request-42", urgency: "high", ttl: 30, repeat },
};
const row = (over: Record<string, unknown> = {}, age = 20_000) => [
  {
    d: { id: "d1", messageId: "m1", channel: "push", status: "sent", attempts: 1 },
    m: { id: "m1", appId: "helpdesk", toUser: oid, createdAt: new Date(Date.now() - age), content, ...over },
  },
];
const item = (readAt: Date | null = null) => [
  { id: "i1", kind: "request_waiting", approval: false, sensitive: false, readAt },
];
const app = [{ name: "Helpdesk" }];
const device = (id: string, endpoint: string) => ({ id, endpoint, p256dh: "p", auth: "a", userOid: oid });

describe("urgent and repeated pushes", () => {
  it("keeps urgency, ttl and repeat with the message", () => {
    const push = { title: "T", urgency: "high" as const, ttl: 0, repeat };
    expect(cleanContent({ text: "x", push }).push).toEqual(push);
    expect(cleanContent({ text: "x", push: { title: "T" } }).push).toEqual({ title: "T" });
  });

  it("uses no collapse key for what repeats or is dropped within a minute", () => {
    expect(collapses(undefined)).toBe(true);
    expect(collapses({ ttl: 3600 })).toBe(true);
    expect(collapses({ ttl: 30 })).toBe(false);
    expect(collapses({ repeat })).toBe(false);
  });

  it("sends a repeat with the same tag, urgent and short-lived, and plans the next from the start time", async () => {
    const t = setup([row(), item(), app, [device("a", GOOGLE), device("b", APPLE)]]);
    await runPushRepeat(t.deps, "d1", 1);

    expect(t.sent.map((m) => m.endpoint)).toEqual([GOOGLE, APPLE]);
    expect(t.sent[0]).toMatchObject({ urgency: "high", ttlSeconds: 30 });
    expect(t.sent[0]!.topic).toBeUndefined();
    expect(JSON.parse(t.sent[0]!.payload)).toMatchObject({ tag: "request-42", title: "Someone is waiting" });
    expect(t.jobs).toHaveLength(1);
    expect(t.jobs[0]).toMatchObject({ name: QUEUES.pushUrgent, data: { deliveryId: "d1", repeat: 2 } });
    // Made 20 s ago: repeat 2 is due 20 s after that, so now, whenever repeat 1 went out.
    expect(Math.abs((t.jobs[0]!.options!.startAfter as Date).getTime() - Date.now())).toBeLessThan(1000);
    expect(t.writes.find((w) => w.op === "insert")?.payload).toMatchObject({ detail: { repeat: 1 } });
  });

  it.each([
    ["it is read", [row(), item(new Date())], 1],
    ["the inbox item is gone", [row(), []], 1],
    ["the last one went out", [row(), item(), app, [device("a", GOOGLE)]], 4],
    ["it is overdue", [row({}, 60_000), item(), app, [device("a", GOOGLE)]], 1],
    ["the content is wiped", [row({ content: null }), item(), app, [device("a", GOOGLE)]], 1],
    ["the message is gone", [[]], 1],
  ] as Array<[string, unknown[][], number]>)("stops when %s", async (_why, results, n) => {
    const t = setup(results);
    await runPushRepeat(t.deps, "d1", n);
    expect(t.sent).toEqual([]);
    expect(t.jobs).toEqual([]);
  });

  it("sends the first one urgent and short-lived, and plans the first repeat", async () => {
    const pending = row({}, 0);
    pending[0]!.d.status = "pending";
    const t = setup([pending, [], item(), app, [], [device("a", GOOGLE), device("b", APPLE)]]);
    await runDelivery(t.deps, "d1", 0);
    expect(t.sent.map((m) => [m.endpoint, m.urgency, m.ttlSeconds, m.topic])).toEqual([
      [GOOGLE, "high", 30, undefined],
      [APPLE, "high", 30, undefined],
    ]);
    expect(t.jobs.filter((j) => j.name === QUEUES.pushUrgent).map((j) => j.data)).toEqual([{ deliveryId: "d1", repeat: 1 }]);
  });

  it.each([
    ["expired", 31_000, []],
    ["no_push_device", 0, [[], item(), app, [], []]],
  ] as Array<[string, number, unknown[][]]>)("skips the first one with the reason %s", async (reason, age, rest) => {
    const pending = row({}, age);
    pending[0]!.d.status = "pending";
    const t = setup([pending, ...rest]);
    await runDelivery(t.deps, "d1", 0);
    expect(t.sent).toEqual([]);
    expect(t.jobs.filter((j) => j.name === QUEUES.pushUrgent)).toEqual([]);
    expect(t.writes.find((w) => w.payload.reason)?.payload).toEqual({ reason });
  });

  it("sends the last repeat and plans nothing after it", async () => {
    const t = setup([row({}, 30_000), item(), app, [device("a", GOOGLE)]]);
    await runPushRepeat(t.deps, "d1", 3);
    expect(t.sent).toHaveLength(1);
    expect(t.jobs).toEqual([]);
  });

  it("hands a failed first send to the ordinary queue, and drops a failed repeat", async () => {
    const t = setup([]);
    const gone = () => {
      throw new Error("database gone");
    };
    (t.deps as { db: unknown }).db = { select: gone };
    await runUrgentPushes(t.deps, [{ data: { deliveryId: "d1" } }, { data: { deliveryId: "d2", repeat: 3 } }]);
    expect(t.jobs).toEqual([{ name: QUEUES.deliver, data: { deliveryId: "d1" }, options: { startAfter: 5 } }]);
  });
});
