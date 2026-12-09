import { describe, expect, it } from "vitest";
import { describeNetworkError, MsgOwlProvider, ProviderError, urlHost } from "../src";

function fetchFailed(code: string): TypeError {
  const cause = Object.assign(new Error(`boom ${code}`), { code });
  return new TypeError("fetch failed", { cause });
}

describe("describeNetworkError", () => {
  it("names the undici cause instead of 'fetch failed'", () => {
    expect(describeNetworkError(fetchFailed("UND_ERR_CONNECT_TIMEOUT"))).toBe("connect timeout");
    expect(describeNetworkError(fetchFailed("EHOSTUNREACH"))).toBe("host unreachable");
    expect(describeNetworkError(fetchFailed("ECONNREFUSED"))).toBe("connection refused");
    expect(describeNetworkError(fetchFailed("ENOTFOUND"))).toBe("DNS lookup failed");
    expect(describeNetworkError(fetchFailed("ESOMETHING"))).toBe("esomething");
  });

  it("recognises AbortSignal.timeout", () => {
    expect(describeNetworkError(new DOMException("The operation was aborted due to timeout", "TimeoutError"))).toBe("timed out");
  });

  it("parses hosts", () => {
    expect(urlHost("https://rest.msgowl.com/balance")).toBe("rest.msgowl.com");
    expect(urlHost("not a url")).toBe("");
  });
});

describe("requestJson network failures", () => {
  it("say which provider, operation and host failed", async () => {
    const sms = new MsgOwlProvider({
      accessKey: "k",
      senderId: "S",
      fetch: async () => {
        throw fetchFailed("UND_ERR_CONNECT_TIMEOUT");
      },
    });
    const err = (await sms.getBalance().catch((e: unknown) => e)) as ProviderError;
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.message).toBe("msgowl: balance rest.msgowl.com: connect timeout");
    expect(err.host).toBe("rest.msgowl.com");
    expect(err.operation).toBe("balance");
    expect(err.retryable).toBe(true);
  });
});
