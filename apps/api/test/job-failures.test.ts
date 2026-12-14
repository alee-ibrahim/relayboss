import { describe, expect, it } from "vitest";
import { NOTIFY_4XX_ATTEMPTS, NOTIFY_RETRY_LIMIT, WebhookDeliveryError, webhookRetryDecision } from "../src/jobs/notify";
import { REPORT_AFTER_FAILURES, reportJobFailure } from "../src/jobs/queue";

describe("webhookRetryDecision", () => {
  it("retries timeouts, network errors and 5xx up to the retry limit", () => {
    expect(webhookRetryDecision(null, 1)).toBe("retry");
    expect(webhookRetryDecision(503, NOTIFY_RETRY_LIMIT)).toBe("retry");
    expect(webhookRetryDecision(null, NOTIFY_RETRY_LIMIT + 1)).toBe("give_up");
  });

  it("gives up on a 4xx after a few attempts, but keeps retrying 408 and 429", () => {
    expect(webhookRetryDecision(404, 1)).toBe("retry");
    expect(webhookRetryDecision(404, NOTIFY_4XX_ATTEMPTS)).toBe("give_up");
    expect(webhookRetryDecision(429, NOTIFY_4XX_ATTEMPTS)).toBe("retry");
    expect(webhookRetryDecision(408, NOTIFY_4XX_ATTEMPTS)).toBe("retry");
  });
});

describe("reportJobFailure", () => {
  const timeout = Object.assign(new Error("msgowl: balance rest.msgowl.com: connect timeout"), {
    provider: "msgowl",
    host: "rest.msgowl.com",
    operation: "balance",
  });

  it("reports only the Nth failure in a row", () => {
    expect(reportJobFailure(timeout, "poll-sms", 1)).toBe(false);
    expect(reportJobFailure(timeout, "poll-sms", REPORT_AFTER_FAILURES - 1)).toBe(false);
    expect(reportJobFailure(timeout, "poll-sms", REPORT_AFTER_FAILURES)).toBe(true);
    expect(reportJobFailure(timeout, "poll-sms", REPORT_AFTER_FAILURES + 1)).toBe(false);
  });

  it("never reports an app's webhook failing", () => {
    const err = new WebhookDeliveryError("helpdesk", "helpdesk.helpdesk.svc", "HTTP 404", 404);
    expect(err.message).toBe("webhook helpdesk (helpdesk.helpdesk.svc): HTTP 404");
    expect(reportJobFailure(err, "notify-app", REPORT_AFTER_FAILURES)).toBe(false);
  });
});
