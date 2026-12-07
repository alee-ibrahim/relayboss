/**
 * Optional error tracking with any Sentry-compatible server (Sentry, GlitchTip, ...). Loaded before the app:
 *   node --import ./dist/instrument.mjs dist/index.mjs
 * SENTRY_DSN unset = nothing is initialised and nothing is sent.
 */
import * as Sentry from "@sentry/node";
import { scrubBreadcrumb, scrubEvent } from "./lib/sentry-scrub";

const dsn = process.env.SENTRY_DSN;
if (dsn) {
  Sentry.init({
    dsn,
    environment: process.env.SENTRY_ENVIRONMENT || "production",
    release: process.env.SENTRY_RELEASE || process.env.RELAYBOSS_VERSION || undefined,
    // Collect no personal or request data at all (the SDK's defaults collect it); beforeSend scrubs the rest.
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
    },
    tracesSampleRate: Number(process.env.SENTRY_TRACES_SAMPLE_RATE || 0),
    beforeSend: (event) => scrubEvent(event),
    beforeBreadcrumb: (crumb) => scrubBreadcrumb(crumb),
  });
}
