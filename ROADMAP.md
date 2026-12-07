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
- [x] Message content retention (`MESSAGE_CONTENT_RETENTION_DAYS`) and redaction (`MESSAGE_CONTENT_REDACT`).

## Access and agents

- [ ] Rate limits and per-token tool allow-lists for admin tokens.
- [ ] MCP OAuth (protected resource metadata) so clients can sign in without a pasted token.
- [ ] Audit log paging, filters and export in the admin UI.
- [ ] Per-sender verification status from Cloudflare Email Sending.
