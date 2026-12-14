import { describe, expect, it } from "vitest";
import { fmtPhone, linkOriginOf } from "./format";

describe("fmtPhone", () => {
  it("groups +960 and North American numbers", () => {
    expect(fmtPhone("9601234567")).toBe("+960 123 4567");
    expect(fmtPhone("12025550199")).toBe("+1 202 555 0199");
  });

  it("adds a + to other stored numbers and leaves anything else as it is", () => {
    expect(fmtPhone("447700900123")).toBe("+447700900123");
    expect(fmtPhone("someone@example.com")).toBe("someone@example.com");
    expect(fmtPhone("12")).toBe("12");
  });
});

describe("linkOriginOf", () => {
  it("keeps scheme, host and port of an http(s) URL", () => {
    expect(linkOriginOf("https://app.example.com")).toBe("https://app.example.com");
    expect(linkOriginOf("https://app.example.com/tickets/1?x=2")).toBe("https://app.example.com");
    expect(linkOriginOf("http://localhost:5173/")).toBe("http://localhost:5173");
  });

  it("rejects anything else", () => {
    expect(linkOriginOf("app.example.com")).toBeNull();
    expect(linkOriginOf("ftp://files.example.com")).toBeNull();
    expect(linkOriginOf("")).toBeNull();
  });
});
