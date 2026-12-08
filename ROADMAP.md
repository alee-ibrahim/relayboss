# Roadmap

The MVP covers the data model, the send/status/attachment API, auto routing with the SMS fallback timer, the four
provider adapters, attachment storage and an admin UI. Deferred:

## Delivery

- [ ] Meta: template header media (documents/images in approved templates) and the 24-hour customer-service
      window; today media is sent as separate messages, which only works inside the window.
- [ ] Meta: track media message ids (only the main text/template message is tracked).
- [ ] Email bounce/complaint events from Cloudflare (event subscriptions) to move email beyond `sent`/`delivered`.
- [ ] Cancel a queued message (`DELETE /v1/messages/{id}`).
- [ ] Scheduled sends (`send_at`).
- [ ] Bulk sends with per-recipient vars.
- [ ] Quiet hours per app.
- [ ] Remove the Evolution adapter once the Meta Cloud API is live everywhere.
- [ ] Meta: react to `account_update` / phone number quality and status webhooks (no session state to track today).

## Responses and errors

- [ ] Publish `@relayboss/client` to npm (today it is a workspace package; copy `packages/client/src/index.ts`).
- [ ] Confirm MsgOwl's exact 422 messages (balance, sender ID, recipient) against a live account; the docs only
      show `{ "message": ... }`, so RelayBoss matches the text loosely.
- [ ] Share the alert throttle (once an hour per provider and code) across replicas.
- [ ] Generate the client types from `/openapi.json` in CI to catch drift.

## Platform

- [ ] Rate limits shared across replicas (Postgres-backed); today limits are per process.
- [ ] Run workers and API as separate deployments (`RELAYBOSS_WORKERS=false` already disables workers).
- [ ] Prometheus metrics and structured (JSON) logs.
- [ ] Integration tests against Postgres + S3 in CI.
- [ ] Helm chart and signed release images.
- [ ] Encrypt provider secrets at rest when stored in the database (today all provider settings are env vars).

## Admin UI

- [ ] Edit app settings (rate limit, allowed templates, webhook URL) in the UI (API exists).
- [ ] Evolution QR pairing from the WhatsApp page.
- [ ] Message log CSV export.

## Done

- [x] Per-app senders (email from-addresses, MsgOwl sender IDs, WhatsApp instance/number), template pins, `from` on send.
- [x] Scoped API keys (`messages:send`, `messages:read`, `attachments:write`) with optional channel limits.
- [x] Admin tokens for AI agents (hashed, expiring, scoped) and an audit log of admin actions.
- [x] MCP endpoint (`/mcp`) for agents.
- [x] Message log with cursor paging and filters, message detail with the content as sent, status timeline and
      attachment download; analytics (volume, delivery/failure/fallback rates, time to deliver, top apps and
      templates, failure reasons) in the admin UI, admin API (OpenAPI) and MCP.
- [x] One error format for the whole API: RFC 9457 problem details with stable codes, hints, request ids and
      friendly per-field validation errors; catalogue in `docs/errors.md`.
- [x] Normalized status model (`queued, sending, sent, delivered, read, failed, fallback_scheduled, skipped,
      cancelled`) with per-channel timestamps and timeline; routing plan with a reason per channel.
- [x] Provider failures mapped to stable delivery error codes with a `retryable` flag (MsgOwl, Meta, Evolution,
      Cloudflare); non-retryable failures fail fast and fall back; operator alerts for balance/credential problems.
- [x] Idempotent replays (`Idempotent-Replayed: true`) and `409 idempotency_conflict`; `X-Request-Id`,
      `RateLimit-*` and `Retry-After` headers; typed status webhooks (`message.sent/delivered/read/failed/fallback`).
- [x] Typed TypeScript client with webhook verification (`packages/client`).
- [x] Message content retention (`MESSAGE_CONTENT_RETENTION_DAYS`) and redaction (`MESSAGE_CONTENT_REDACT`).
- [x] WhatsApp connection tracking (Evolution `CONNECTION_UPDATE` + 5-minute check): state per instance in the admin
      UI, admin API and MCP; disconnected/reconnected operator alerts once per incident; auto routing sends SMS
      while the instance is down.

## Access and agents

- [ ] Rate limits and per-token tool allow-lists for admin tokens.
- [ ] MCP OAuth (protected resource metadata) so clients can sign in without a pasted token.
- [ ] Audit log paging, filters and export in the admin UI.
- [ ] Per-sender verification status from Cloudflare Email Sending.
