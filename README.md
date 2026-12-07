# RelayBoss

A self-hosted, multi-channel notification service. Your internal apps call **one HTTP API**; RelayBoss
picks the channel — WhatsApp, SMS or email — renders the right template in Dhivehi or English, sends it,
falls back when a channel does not deliver, and keeps an audit log of everything.

- **Channels:** WhatsApp ([Evolution API](https://github.com/EvolutionAPI/evolution-api) or the
  [Meta WhatsApp Cloud API](https://developers.facebook.com/docs/whatsapp/cloud-api)),
  SMS ([MsgOwl](https://msgowl.com/docs)), email ([Cloudflare Email Service](https://developers.cloudflare.com/email-service/)).
- **Templates** per message type, namespaced per app (`helpdesk.ticket_updated`), each with WhatsApp / SMS / email
  variants in Dhivehi (Thaana, right-to-left) and English.
- **Attachments** in any S3-compatible store, deduplicated by hash, sent natively on WhatsApp and email and as a
  signed download link on SMS.
- **Queue** on the same Postgres ([pg-boss](https://github.com/timgit/pg-boss)): retries with backoff, delayed SMS
  fallback, idempotency, cron polling.
- **Admin UI** (React + [shadcn/ui](https://ui.shadcn.com)) behind any OIDC provider: message log, templates,
  apps with their senders and scoped keys, opt-outs, WhatsApp connection status, admin tokens and audit log.
- **AI agents:** scoped, expiring admin tokens and an [MCP](https://modelcontextprotocol.io) endpoint.

Status: early MVP. See [ROADMAP.md](ROADMAP.md).

## Routing rules

`channels: "auto"` (the default):

| Situation | What is sent |
| --- | --- |
| Phone known to be on WhatsApp, or not yet checked | WhatsApp. If it is not **delivered** within `SMS_FALLBACK_MINUTES` (default 10), or the provider reports a failure, the same message goes out by SMS. |
| Phone known **not** to be on WhatsApp | SMS straight away. |
| Email address given and the template has an email variant | Email as well. |
| Recipient on the opt-out list | Nothing on that channel (recorded as `skipped: opted_out`). |

WhatsApp lookups (Evolution) are cached for `WHATSAPP_LOOKUP_TTL_DAYS` (default 30). The Meta Cloud API has no
lookup: an "undeliverable" error marks the number as not on WhatsApp and triggers the SMS fallback.

Apps can force channels instead, e.g. `"channels": ["sms"]` or `["whatsapp", "email"]`. A forced channel that
cannot be used (no address, no template variant, opted out) is recorded as `skipped` with the reason. There is
no fallback for forced channels.

SMS text is checked before queueing: GSM-7 text fits 160 characters per SMS (153 per part when split), anything
else — including all Thaana — is UCS-2 with 70 (67) characters. Messages over `SMS_MAX_SEGMENTS` are rejected
with `422 sms_too_long`.

## Quick start (local)

Requires [mise](https://mise.jdx.dev) (pins Node and pnpm) and Docker.

```sh
mise install
pnpm install
cp .env.example .env              # set SIGNING_SECRET; ADMIN_AUTH_DISABLED=true for local work
docker compose up -d              # Postgres + S3 (add --profile whatsapp for Evolution API)
pnpm dev:api                      # http://localhost:8080 (runs migrations, starts workers)
pnpm dev:admin                    # http://localhost:5173
```

Create an app and an API key (or use the admin UI):

```sh
cd apps/api
pnpm exec tsx src/cli.ts app:create helpdesk "Helpdesk" https://helpdesk.example.com/hooks/relayboss
pnpm exec tsx src/cli.ts key:create helpdesk "production"   # all scopes; use the admin UI to limit scopes/channels
```

In the container image the same commands are `node dist/cli.mjs ...`.

API reference: `GET /openapi.json`, Swagger UI at `/docs`.

## API examples

Send a message (the app's key is a bearer token):

```sh
curl -X POST http://localhost:8080/v1/messages \
  -H "Authorization: Bearer rb_helpdesk_..." \
  -H "Idempotency-Key: ticket-1042-reply" \
  -H "Content-Type: application/json" \
  -d '{
    "to": { "phone": "+960 7xx xxxx", "email": "host@example.com" },
    "template": "helpdesk.ticket_updated",
    "lang": "dv",
    "vars": { "visitor": "Alex", "gate": "#1042" },
    "channels": "auto",
    "attachments": []
  }'
```

`202 Accepted` returns the message with one entry per channel. Repeating the request with the same
`Idempotency-Key` returns the original message (`200`).

```json
{
  "id": "6f1c…",
  "app": "helpdesk",
  "template": "helpdesk.ticket_updated",
  "lang": "dv",
  "status": "queued",
  "deliveries": [
    { "id": "…", "channel": "whatsapp", "status": "pending", "provider": null, "provider_message_id": null,
      "reason": null, "error": null, "fallback_for": null, "updated_at": "…" },
    { "id": "…", "channel": "email", "status": "pending", "…": "…" }
  ]
}
```

Check status: `GET /v1/messages/{id}`. Delivery statuses: `pending → sent → delivered → read`, or `failed`,
`skipped`, `cancelled`. Message status: `queued`, `sending`, `delivered`, `partial`, `failed`.

Upload an attachment, then pass its id in `attachments`:

```sh
curl -X POST http://localhost:8080/v1/attachments -H "Authorization: Bearer rb_helpdesk_..." -F file=@pass.pdf
# or let RelayBoss fetch it (host must be in ATTACHMENT_URL_ALLOWED_HOSTS):
curl -X POST http://localhost:8080/v1/attachments -H "Authorization: Bearer rb_helpdesk_..." \
  -H "Content-Type: application/json" -d '{"url": "https://files.example.com/pass.pdf"}'
```

### Senders

Each app has its own senders, managed on the **Apps** page:

- **Email:** from-addresses with an optional display name and reply-to. Their domain must be in
  `EMAIL_ALLOWED_DOMAINS` (empty = the domain of `EMAIL_FROM`).
- **SMS:** MsgOwl sender IDs. With the `sms_headers.read` scope on the MsgOwl key, the admin UI lists the
  account's sender IDs (`GET /sms_headers`) to choose from.
- **WhatsApp:** one Evolution instance name or Meta `phone_number_id` per app.

One sender per channel is the default. A message can pick another of its app's senders:

```json
{ "template": "hr.payslip", "to": { "email": "staff@example.com" }, "from": { "email": "hr@example.com", "sms": "ExampleHR" } }
```

A `from` that is not on the app's list is refused with `403 sender_not_allowed`. Templates can pin a sender
(used when the sending app has it). Order: request `from`, template pin, app default, then the global
`EMAIL_FROM` / `MSGOWL_SENDER_ID` / WhatsApp settings.

### API key scopes

Keys carry scopes: `messages:send`, `messages:read`, `attachments:write` (all three by default), and optionally
a list of channels they may send on. A missing scope or channel answers `403 insufficient_scope` /
`403 channel_not_allowed`; with `channels: "auto"` a channel-limited key only routes over its channels.
The key is shown once.

### Status webhooks to your app

Give an app a status webhook URL and RelayBoss POSTs every status change (`delivered`, `read`, `failed`, ...):

```json
{ "type": "message.status", "message": { "id": "…", "status": "delivered", "deliveries": [] },
  "delivery": { "id": "…", "channel": "whatsapp", "status": "delivered" } }
```

Verify the `RelayBoss-Signature: t=<unix>,v1=<hex>` header: `v1` is HMAC-SHA256 of `"<t>.<raw body>"` with the
app's webhook secret (shown once when the app is created). Failed deliveries are retried with backoff.

## Providers

| Variable | Values |
| --- | --- |
| `WHATSAPP_PROVIDER` | `evolution`, `meta`, `none` |
| `SMS_PROVIDER` | `msgowl`, `none` |
| `EMAIL_PROVIDER` | `cloudflare`, `none` |

Switching WhatsApp from Evolution to Meta is configuration only.

**Evolution API** (self-hosted WhatsApp Web bridge): `EVOLUTION_BASE_URL`, `EVOLUTION_API_KEY`,
`EVOLUTION_INSTANCE`. Point the instance webhook (event `MESSAGES_UPDATE`) at
`/webhooks/evolution?token=<EVOLUTION_WEBHOOK_TOKEN>` on an internal address.

**Meta WhatsApp Cloud API:** `META_ACCESS_TOKEN`, `META_PHONE_NUMBER_ID`, `META_API_VERSION`, `META_APP_SECRET`
(verifies `X-Hub-Signature-256`), `META_VERIFY_TOKEN`. Subscribe the app's webhook to `messages` at
`https://<public host>/webhooks/meta`. Business-initiated messages need an approved template: set the Meta
template name, language and parameter order on the WhatsApp variant.

**MsgOwl** (SMS): `MSGOWL_ACCESS_KEY`, `MSGOWL_SENDER_ID`. MsgOwl has no delivery webhook, so RelayBoss polls
`GET /messages/:id` every minute. Sends are throttled under MsgOwl's 50 requests/minute limit, and a `429`
is retried after its `Retry-After`.

**Cloudflare Email Service** (REST API, `POST /accounts/{account_id}/email/sending/send`):
`CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` (Email Sending permission), `EMAIL_FROM` (fallback sender) on a
domain set up for Email Sending, `EMAIL_ALLOWED_DOMAINS` for per-app senders. Messages are capped at 25 MiB including attachments. Dhivehi emails are rendered right-to-left
with a larger (about 1.3×) font.

**Storage:** any S3-compatible service (`S3_ENDPOINT`, `S3_BUCKET`, keys, `S3_FORCE_PATH_STYLE`). Files are
kept for `ATTACHMENT_RETENTION_DAYS` (30); the audit log keeps name, hash and size after that.

**Admin sign-in:** any OIDC provider with discovery (Entra ID, Keycloak, Authentik, ...): `OIDC_ISSUER`,
`OIDC_CLIENT_ID` (a public SPA client with redirect URI `https://<host>/`), `OIDC_SCOPES`, `OIDC_AUDIENCE`.
Restrict admins with `OIDC_ADMIN_CLAIM` / `OIDC_ADMIN_VALUE` (e.g. a group id in the `groups` claim).

**Error tracking (optional):** `SENTRY_DSN` of any Sentry-compatible server (Sentry, GlitchTip), plus
`SENTRY_ENVIRONMENT` and `SENTRY_TRACES_SAMPLE_RATE` (default 0). Unset = off. Reports never include request bodies,
headers, cookies or user identity, and e-mail addresses, phone numbers, tokens and keys are redacted.

## Running in production

The container image is published on each release tag as `ghcr.io/alee-ibrahim/relayboss:<version>` (linux/amd64,
scanned, signed with cosign, SBOM and provenance attestations). Things to know:

- **Migrations** run at startup by default. To run them as a separate step (an init container or a job), use
  `node dist/cli.mjs migrate` and set `MIGRATE_ON_START=false` on the API. Either way, migrations hold a Postgres
  advisory lock, so several replicas can start at the same time.
- **Replicas:** the API is stateless; pg-boss coordinates the workers through Postgres, so every replica can run
  them (`RELAYBOSS_WORKERS=false` turns them off in a replica).
- **Attachment storage:** the daily cleanup job deletes expired blobs. A bucket lifecycle rule that expires objects
  after `ATTACHMENT_RETENTION_DAYS` is a safe backstop: every upload rewrites its blob, so a blob shared by a newer
  attachment is never older than that attachment.
- **Health:** `GET /healthz`.

## AI agents: admin tokens and MCP

A signed-in admin can create **admin tokens** (`rba_…`, page *Agents & audit*) for AI agents and scripts. Tokens
are stored hashed, expire (at most `ADMIN_TOKEN_MAX_DAYS`, default 90) and can be revoked. Scopes:

| Scope | Allows |
| --- | --- |
| `admin:read` | message log and delivery status, templates, apps and senders, opt-outs, audit log |
| `admin:write` | edit templates and senders, add/remove opt-outs, send test messages |

Tokens can never create API keys, apps or other admin tokens. The admin API (`/admin/api/*`) accepts them as
a bearer token, and every token request (plus every change by a signed-in admin) goes to the audit log.

**MCP:** `POST /mcp` is a stateless [Model Context Protocol](https://modelcontextprotocol.io) endpoint
(Streamable HTTP) authenticated with an admin token. Tools: `search_messages`, `get_message`, `list_templates`,
`get_template`, `update_template`, `list_apps`, `add_opt_out`, `remove_opt_out`, `send_test_message`. A token
only sees the tools its scopes allow. Example client config:

```json
{ "mcpServers": { "relayboss": { "type": "http", "url": "https://relayboss.example.com/mcp",
  "headers": { "Authorization": "Bearer rba_..." } } } }
```

## Exposure

Only two routes need to be reachable from the internet:

- `GET /d/{token}` — signed, expiring (7 days) attachment downloads linked from SMS;
- `GET|POST /webhooks/meta` — Meta webhooks (signature-checked).

Keep `/v1/*`, `/admin/*`, `/mcp`, `/webhooks/evolution`, `/docs` and `/openapi.json` on your internal network.

## Development

pnpm monorepo:

```
apps/api            Hono API, pg-boss workers, Drizzle schema + migrations
apps/admin          React + Vite + shadcn/ui admin UI (hono/client typed RPC)
packages/providers  WhatsApp / SMS / email provider adapters
packages/shared     Routing, templates, SMS length, phone numbers
```

`pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`. After changing `apps/api/src/db/schema.ts`, run
`pnpm db:generate` and commit the new migration.

## License

[Apache-2.0](LICENSE)
