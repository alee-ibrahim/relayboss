import { drizzle } from "drizzle-orm/node-postgres";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import type { Db } from "../src/db/client";
import * as schema from "../src/db/schema";
import { adminOptOutsQuery, adminOptOutView } from "../src/services/opt-outs";
import { testDeps } from "../src/test-deps";

const sqlDb = drizzle.mock({ schema }) as unknown as Db;
const t0 = new Date("2026-12-12T08:00:00Z");

/** Drizzle stand-in: every select resolves to the next queued result. */
function scriptDb(results: unknown[][]) {
  let selects = 0;
  const chain = (result: unknown): unknown => {
    const p: unknown = new Proxy(function () {}, {
      get(_t, prop) {
        if (prop === "then") return (ok: (v: unknown) => unknown, fail: (e: unknown) => unknown) => Promise.resolve(result).then(ok, fail);
        return () => p;
      },
    });
    return p;
  };
  const db = {
    select: () => {
      selects++;
      return chain(results.shift() ?? []);
    },
  };
  return { db: db as unknown as Db, selects: () => selects };
}

const optOut = (over: Record<string, unknown> = {}) => ({
  id: "o1",
  kind: "phone",
  value: "9601234567",
  appId: "helpdesk",
  channel: null,
  reason: null,
  source: "admin",
  createdAt: t0,
  ...over,
});

describe("admin opt-outs query", () => {
  it("left-joins the app and the contact by kind and value in one query", () => {
    const q = adminOptOutsQuery({ db: sqlDb }).toSQL();
    const s = q.sql.replace(/\s+/g, " ");
    expect(s).toContain(`left join "apps" on "apps"."id" = "opt_outs"."app_id"`);
    expect(s).toContain(
      `left join "contacts" on (("opt_outs"."kind" = $1 and "contacts"."phone" = "opt_outs"."value") or ("opt_outs"."kind" = $2 and "contacts"."email" = "opt_outs"."value"))`,
    );
    expect(q.params.slice(0, 2)).toEqual(["phone", "email"]);
    expect(s).toContain(`order by "opt_outs"."created_at" desc`);
  });

  it("searches the number, the contact's name and the number's digits", () => {
    const q = adminOptOutsQuery({ db: sqlDb }, { q: "+960 793" }).toSQL();
    const s = q.sql.replace(/\s+/g, " ");
    expect(s).toContain(`"opt_outs"."value" ilike`);
    expect(s).toContain(`"contacts"."name" ilike`);
    expect(s).toContain(`"opt_outs"."value" like`);
    expect(q.params).toEqual(expect.arrayContaining(["%+960 793%", "%960793%"]));
  });

  it("does not add the digits match for a plain name", () => {
    const q = adminOptOutsQuery({ db: sqlDb }, { q: "aisha" }).toSQL();
    expect(q.sql).toContain(`"contacts"."name" ilike`);
    expect(q.sql).not.toMatch(/"value" like/);
  });

  it("keeps the other filters", () => {
    const q = adminOptOutsQuery({ db: sqlDb }, { app: "helpdesk", channel: "sms" }).toSQL();
    expect(q.params).toEqual(expect.arrayContaining(["helpdesk", "phone", "sms"]));
  });
});

describe("admin opt-out view", () => {
  it("carries the app name and the matched contact", () => {
    expect(
      adminOptOutView({
        o: optOut(),
        appName: "Visitor Management",
        contactId: "c1",
        contactName: "Alex Morgan",
        contactOrganisation: "Example Ltd",
      } as never),
    ).toMatchObject({
      id: "o1",
      value: "9601234567",
      app: "helpdesk",
      app_name: "Visitor Management",
      contact: { id: "c1", name: "Alex Morgan", organisation: "Example Ltd" },
      created_at: t0.toISOString(),
    });
  });

  it("has no contact when none matched, and no app name for every app", () => {
    const v = adminOptOutView({ o: optOut({ appId: null }), appName: null, contactId: null, contactName: null, contactOrganisation: null } as never);
    expect(v.contact).toBeNull();
    expect(v.app_name).toBeNull();
  });
});

describe("GET /admin/api/opt-outs", () => {
  it("returns contacts and app names from a single select", async () => {
    const s = scriptDb([
      [
        { o: optOut(), appName: "Helpdesk", contactId: "c1", contactName: "Alex Morgan", contactOrganisation: null },
        { o: optOut({ id: "o2", value: "9607771234" }), appName: "Helpdesk", contactId: null, contactName: null, contactOrganisation: null },
      ],
    ]);
    const res = await createApp(testDeps({ db: s.db })).request("/admin/api/opt-outs?q=aisha");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      items: [
        { id: "o1", app_name: "Helpdesk", contact: { id: "c1", name: "Alex Morgan" } },
        { id: "o2", contact: null },
      ],
    });
    expect(s.selects()).toBe(1);
  });

  it("is in the OpenAPI document", async () => {
    const doc = (await (await createApp(testDeps()).request("/openapi.json")).json()) as { paths: Record<string, unknown> };
    expect(Object.keys(doc.paths)).toContain("/admin/api/opt-outs");
  });
});
