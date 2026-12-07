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
- [ ] Message log retention policy and redaction of `vars` after N days.
- [ ] Helm chart and signed release images.
- [ ] Encrypt provider secrets at rest when stored in the database (today all provider settings are env vars).

## Admin UI

- [ ] Template preview with sample variables (API: `POST /admin/api/templates/{id}/preview` exists).
- [ ] Edit app settings (rate limit, allowed templates, webhook URL) in the UI (API exists).
- [ ] Evolution QR pairing from the WhatsApp page.
- [ ] Message log paging and CSV export.
- [ ] Audit of admin actions.
