import { describe, expect, it } from "vitest";
import { fmtPhone } from "./format";

describe("fmtPhone", () => {
  it("groups Maldives and North American numbers", () => {
    expect(fmtPhone("9607936690")).toBe("+960 793 6690");
    expect(fmtPhone("12025550199")).toBe("+1 202 555 0199");
  });

  it("adds a + to other stored numbers and leaves anything else as it is", () => {
    expect(fmtPhone("447700900123")).toBe("+447700900123");
    expect(fmtPhone("someone@example.com")).toBe("someone@example.com");
    expect(fmtPhone("12")).toBe("12");
  });
});
