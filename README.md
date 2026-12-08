<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.svg">
  <img alt="RelayBoss" src="docs/assets/logo.svg" width="360">
</picture>

**One API for WhatsApp, SMS and email notifications — self-hosted, with automatic fallback.**

[![CI](https://img.shields.io/github/actions/workflow/status/alee-ibrahim/relayboss/ci.yml?branch=main&label=CI&logo=github)](https://github.com/alee-ibrahim/relayboss/actions/workflows/ci.yml)
[![API docs](https://img.shields.io/badge/API_docs-Scalar-1A1A1A?logo=readthedocs&logoColor=white)](https://alee-ibrahim.github.io/relayboss/)
[![Release](https://img.shields.io/github/v/release/alee-ibrahim/relayboss?sort=semver)](https://github.com/alee-ibrahim/relayboss/releases/latest)
[![Container](https://img.shields.io/badge/ghcr.io-alee--ibrahim%2Frelayboss-2496ED?logo=docker&logoColor=white)](https://github.com/alee-ibrahim/relayboss/pkgs/container/relayboss)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)](tsconfig.base.json)
[![PRs welcome](https://img.shields.io/badge/PRs-welcome-brightgreen)](CONTRIBUTING.md)

[Quick start](#quick-start) · [API docs](https://alee-ibrahim.github.io/relayboss/) · [API](#api-examples) ·
[Configuration](#configuration) · [Providers](#providers) · [AI agents](#ai-agents-admin-tokens-and-mcp) ·
[Security](#security-model) · [Roadmap](ROADMAP.md)

</div>

---

## Why RelayBoss?

Every internal app ends up needing "send this person a message". Without a shared service, each one grows its own
WhatsApp bridge, SMS client, email setup, retry logic and templates — and nobody can say what was sent to whom.

RelayBoss is that shared service. Your apps call **one HTTP API**; RelayBoss picks the channel — WhatsApp, SMS or
email — renders the right template in Dhivehi or English, sends it, falls back to SMS when WhatsApp does not
deliver, and keeps an audit log of everything. It runs as a single container next to Postgres and any
S3-compatible store.

> **Status:** early MVP. See the [roadmap](ROADMAP.md) for what is next.

## Features

<table>
<tr>
<td width="50%" valign="top">

**Smart routing** — `channels: "auto"` sends WhatsApp first and falls back to SMS if it is not delivered in
time; email goes out alongside when the template has an email variant. Or force specific channels.

</td>
<td width="50%" valign="top">

**Pluggable providers** — WhatsApp via [Evolution API](https://github.com/EvolutionAPI/evolution-api) or the
[Meta Cloud API](https://developers.facebook.com/docs/whatsapp/cloud-api), SMS via
[MsgOwl](https://msgowl.com/docs), email via [Cloudflare Email Service](https://developers.cloudflare.com/email-service/).
Switching is configuration only.

</td>
</tr>
<tr>
<td valign="top">

**Templates** — one template per message type, namespaced per app (`helpdesk.ticket_updated`), with WhatsApp / SMS /
email variants in Dhivehi (Thaana, right-to-left) and English.

</td>
<td valign="top">

**Attachments** — stored in any S3-compatible bucket, deduplicated by hash, sent natively on WhatsApp and email
and as a signed, expiring download link on SMS.

</td>
</tr>
<tr>
<td valign="top">

**Reliable queue** — [pg-boss](https://github.com/timgit/pg-boss) on the same Postgres: retries with backoff,
delayed fallback, idempotency keys, delivery polling. No Redis.

</td>
<td valign="top">

**Per-app senders and scoped keys** — each app has its own email from-addresses, SMS sender IDs and WhatsApp
number, and API keys limited by scope and channel.

</td>
</tr>
<tr>
<td valign="top">

**Admin UI** — React + [shadcn/ui](https://ui.shadcn.com) behind any OIDC provider: message log, templates with
live preview, apps and keys, opt-outs, WhatsApp status, admin tokens and audit log.

</td>
<td valign="top">

**Built for AI agents** — scoped, expiring admin tokens and a [Model Context Protocol](https://modelcontextprotocol.io)
endpoint, so agents can search the log, edit templates and send tests.

</td>
</tr>
<tr>
<td valign="top">

**Status webhooks** — every delivery status change is POSTed to your app, signed with HMAC-SHA256.

</td>
<td valign="top">

**Supply-chain hygiene** — release images are Trivy-scanned, cosign-signed and ship SBOM and SLSA provenance
attestations.

</td>
</tr>
</table>

## How routing works

With `channels: "auto"` (the default):

```mermaid
flowchart LR
    A([POST /v1/messages]) --> O{Opted out?}
    O -- yes --> S[skipped: opted_out]
    O -- no --> W{Phone on WhatsApp?}
    W -- "yes / not checked yet" --> WA[Send WhatsApp]
    W -- "known: no" --> SMS[Send SMS]
    WA --> D{Delivered within<br/>SMS_FALLBACK_MINUTES?}
    D -- yes --> OK([delivered / read])
    D -- "no, or provider failure" --> SMS
    A --> E{Email address and<br/>email variant?}
    E -- yes --> EM[Send email too]
```

| Situation | What is sent |
| --- | --- |
| Phone known to be on WhatsApp, or not yet checked | WhatsApp. If it is not **delivered** within `SMS_FALLBACK_MINUTES` (default 10), or the provider reports a failure, the same message goes out by SMS. |
| Phone known **not** to be on WhatsApp | SMS straight away. |
| WhatsApp instance disconnected (Evolution) | SMS straight away while it is down (WhatsApp is still queued if SMS cannot be used). |
| Email address given and the template has an email variant | Email as well. |
| Recipient on the opt-out list | Nothing on that channel (recorded as `skipped: opted_out`). |

- WhatsApp lookups (Evolution) are cached for `WHATSAPP_LOOKUP_TTL_DAYS` (default 30). The Meta Cloud API has no
  lookup: an "undeliverable" error marks the number as not on WhatsApp and triggers the SMS fallback.
- Every send response explains the decision per channel in `plan` (`send`, `fallback` or `skip`, with a reason
  such as "The number is on WhatsApp (checked 2026-12-05)." or "No email address given."). Channels the API key
  may not use, or with no provider configured, are routed around.
- Apps can force channels, e.g. `"channels": ["sms"]` or `["whatsapp", "email"]`. A forced channel that cannot be
  used (no address, no template variant, opted out) is recorded as `skipped` with the reason. Forced channels have
  no fallback.
- SMS length is checked before queueing: GSM-7 fits 160 characters per SMS (153 per part when split); anything else,
  including all Thaana, is UCS-2 with 70 (67). Messages over `SMS_MAX_SEGMENTS` are rejected with `422 sms_too_long`.

## Architecture

```mermaid
flowchart LR
    subgraph clients [Your side]
        apps[Internal apps]
        admins[Admins via OIDC]
        agents[AI agents]
    end
    subgraph rb [RelayBoss container]
        api[Hono API<br/>/v1 · /admin/api · /mcp]
        ui[Admin UI<br/>React + shadcn/ui]
        workers[pg-boss workers<br/>send · fallback · poll · cleanup]
    end
    pg[(Postgres<br/>data + queue)]
    s3[(S3-compatible<br/>attachments)]
    subgraph providers [Providers]
        wa[WhatsApp<br/>Evolution / Meta]
        sms[SMS<br/>MsgOwl]
        mail[Email<br/>Cloudflare]
    end
    apps -- API key --> api
    admins --> ui --> api
    agents -- admin token --> api
    api --> pg
    api --> s3
    workers --> pg
    workers --> wa & sms & mail
    wa -. status webhooks .-> api
    workers -. signed status webhooks .-> apps
```

One image serves the API, the workers and the built admin UI. The API is stateless; pg-boss coordinates workers
through Postgres, so you can run several replicas.

## Quick start

### Docker Compose

```sh
git clone https://github.com/alee-ibrahim/relayboss.git && cd relayboss
cp .env.example .env    # set SIGNING_SECRET (openssl rand -base64 48); ADMIN_AUTH_DISABLED=true to try it locally
docker compose --profile app up -d --build
```

This starts Postgres, an S3-compatible store (RustFS), Evolution API and RelayBoss on
[http://localhost:8080](http://localhost:8080) (admin UI at `/`, API reference at `/docs`, OpenAPI at `/openapi.json`).
Without `--profile app` you get only Postgres and S3, for running RelayBoss from source.

### Published image

Releases are published to GHCR (linux/amd64):

```sh
docker pull ghcr.io/alee-ibrahim/relayboss:latest
```

Pin a version (`ghcr.io/alee-ibrahim/relayboss:0.1`) in production. Each release lists the image digest and how to
verify its signature with `cosign` and `gh attestation verify`.

### From source

Requires [mise](https://mise.jdx.dev) (pins Node and pnpm) and Docker.

```sh
mise install
pnpm install
cp .env.example .env              # set SIGNING_SECRET; ADMIN_AUTH_DISABLED=true for local work
docker compose up -d              # Postgres + S3 (add --profile whatsapp for Evolution API)
pnpm dev:api                      # http://localhost:8080 (runs migrations, starts workers)
pnpm dev:admin                    # http://localhost:5173
```

### Create an app and an API key

Use the admin UI (**Apps & keys**) or the CLI:

```sh
cd apps/api
pnpm exec tsx src/cli.ts app:create helpdesk "Helpdesk" https://helpdesk.example.com/hooks/relayboss
pnpm exec tsx src/cli.ts key:create helpdesk "production"   # all scopes; use the admin UI to limit scopes/channels
```

In the container image the same commands are `node dist/cli.mjs ...`. The key is shown once.

## API examples

Full reference: **[alee-ibrahim.github.io/relayboss](https://alee-ibrahim.github.io/relayboss/)** (published from `main`),
or on your own instance `GET /openapi.json` and an interactive [Scalar](https://scalar.com) reference at `/docs`, with code samples for
every operation (curl, JavaScript, Python, Go, PHP, C#, ...).

**Send a message** (the app's key is a bearer token):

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

`202 Accepted` returns the message, the routing **plan** with a reason per channel, and one entry per channel
(`Location` points at it). Repeating the request with the same `Idempotency-Key` and body returns the original
message with `Idempotent-Replayed: true`; the same key with a different body is `409 idempotency_conflict`.

```json
{
  "id": "6f1c…",
  "object": "message",
  "app": "helpdesk",
  "template": "helpdesk.ticket_updated",
  "lang": "dv",
  "status": "queued",
  "to": { "phone": "9607771234", "email": "host@example.com" },
  "plan": [
    { "channel": "whatsapp", "decision": "send", "reason_code": "on_whatsapp",
      "reason": "The number is on WhatsApp (checked 2026-12-05).", "sender": "main" },
    { "channel": "sms", "decision": "fallback", "reason_code": "sms_fallback", "fallback_after_minutes": 10,
      "reason": "Sent only if WhatsApp fails, or is not delivered within 10 minutes of being sent.", "sender": "Example" },
    { "channel": "email", "decision": "send", "reason_code": "email_given",
      "reason": "An email address was given.", "sender": "noreply@example.com" }
  ],
  "channels": [
    { "id": "…", "channel": "whatsapp", "status": "queued", "error": null, "timestamps": { "queued_at": "…" }, "…": "…" },
    { "id": "…", "channel": "email", "status": "queued", "…": "…" },
    { "id": null, "channel": "sms", "status": "fallback_scheduled", "fallback_for": "…", "scheduled_at": null, "…": "…" }
  ],
  "links": { "self": "https://relay.example.com/v1/messages/6f1c…" }
}
```

**Check status** — the same shape, with per-channel `status`, `error`, `timestamps` and `timeline`:

```sh
curl http://localhost:8080/v1/messages/6f1c… -H "Authorization: Bearer rb_helpdesk_..."
```

Statuses are the same for every provider: `queued → sending → sent → delivered → read`, or `failed`,
`fallback_scheduled`, `skipped`, `cancelled`. A failed channel says why in provider-neutral terms:

```json
"error": { "code": "recipient_invalid", "reason": "The operator reported the number as invalid.", "retryable": false,
           "provider_code": "delivery_status=6 sms_status=6", "provider_message": null }
```

The provider's raw answer stays available, apart, in `provider_response`.

**Errors** are `application/problem+json` with a stable `code`, a `hint` and the `request_id` (also in the
`X-Request-Id` header; send your own to trace a call). Validation errors list every field:

```json
{ "type": "https://alee-ibrahim.github.io/relayboss/errors.html#validation_failed",
  "title": "Request validation failed", "status": 400, "code": "validation_failed",
  "detail": "body.to.phone: Must be at least 3 characters long.",
  "hint": "Fix the fields listed in `errors` and send the request again.", "request_id": "req_…",
  "errors": [{ "field": "body.to.phone", "code": "too_small", "message": "Must be at least 3 characters long." }] }
```

Every request and delivery error code, the status model, the plan reasons and how each provider's responses are
mapped are in [docs/errors.md](docs/errors.md), published as the
[error catalogue](https://alee-ibrahim.github.io/relayboss/errors.html) that every `type` URL points at (`ERROR_DOCS_URL` changes it).
Responses carry `RateLimit-Limit/Remaining/Reset/Policy`;
`429` and `503` add `Retry-After`.

**TypeScript client** — [`packages/client`](packages/client/src/index.ts) (`@relayboss/client`, no dependencies)
wraps the API with typed results and errors:

```ts
import { RelayBoss, RelayBossError } from "@relayboss/client";

const rb = new RelayBoss({ baseUrl: "https://relay.example.com", apiKey: process.env.RELAYBOSS_KEY! });
try {
  const { message, replayed } = await rb.sendMessage(
    { to: { phone: "+960 7xx xxxx" }, template: "helpdesk.ticket_updated", lang: "dv", vars: { visitor: "Alex" } },
    { idempotencyKey: "ticket-1042-reply" },
  );
  console.log(message.status, message.plan.map((p) => `${p.channel}: ${p.decision} (${p.reason})`));
} catch (err) {
  if (err instanceof RelayBossError) console.error(err.code, err.problem.detail, err.hint, err.requestId);
}
```

**Attachments** — upload a file (or let RelayBoss fetch a URL), then pass its id in `attachments`:

```sh
curl -X POST http://localhost:8080/v1/attachments -H "Authorization: Bearer rb_helpdesk_..." -F file=@pass.pdf

# fetch by URL (the host must be in ATTACHMENT_URL_ALLOWED_HOSTS):
curl -X POST http://localhost:8080/v1/attachments -H "Authorization: Bearer rb_helpdesk_..." \
  -H "Content-Type: application/json" -d '{"url": "https://files.example.com/pass.pdf"}'
```

<details>
<summary><b>Choosing a sender per message</b></summary>

Each app has its own senders, managed on the **Apps & keys** page:

- **Email:** from-addresses with an optional display name and reply-to. Their domain must be in
  `EMAIL_ALLOWED_DOMAINS` (empty = the domain of `EMAIL_FROM`).
- **SMS:** MsgOwl sender IDs. With the `sms_headers.read` scope on the MsgOwl key, the admin UI lists the
  account's sender IDs to choose from.
- **WhatsApp:** one Evolution instance name or Meta `phone_number_id` per app.

One sender per channel is the default. A message can pick another of its app's senders:

```json
{ "template": "hr.payslip", "to": { "email": "staff@example.com" }, "from": { "email": "hr@example.com", "sms": "ExampleHR" } }
```

A `from` that is not on the app's list is refused with `403 sender_not_allowed`. Templates can pin a sender (used
when the sending app has it). Order: request `from`, template pin, app default, then the global `EMAIL_FROM` /
`MSGOWL_SENDER_ID` / WhatsApp settings.

</details>

<details>
<summary><b>Status webhooks to your app</b></summary>

Give an app a status webhook URL and RelayBoss POSTs an event for every channel change: `message.sent`,
`message.delivered`, `message.read`, `message.failed`, `message.fallback`. Every event has the same shape, and
`data.message` is exactly what `GET /v1/messages/{id}` returns:

```json
{ "id": "evt_…", "object": "event", "type": "message.delivered", "created_at": "…",
  "data": { "channel": { "id": "…", "channel": "whatsapp", "status": "delivered", "…": "…" },
            "message": { "id": "…", "status": "delivered", "plan": [], "channels": [] } } }
```

Headers: `RelayBoss-Event-Id`, `RelayBoss-Event-Type`, `RelayBoss-Timestamp` and
`RelayBoss-Signature: t=<unix>,v1=<hex>`, where `v1` is HMAC-SHA256 of `"<t>.<raw body>"` with the app's webhook
secret (shown once when the app is created). Check it in constant time, reject timestamps more than 5 minutes off,
and deduplicate on the event `id` — or use `verifyWebhook(secret, rawBody, signatureHeader)` from
`@relayboss/client`. Non-2xx answers are retried with backoff (up to 8 times, same event id). Details in
[docs/errors.md](docs/errors.md#status-webhooks).

</details>

## Configuration

All settings are environment variables; [`.env.example`](.env.example) is a complete, commented starting point.

| Variable | Default | Description |
| --- | --- | --- |
| **Core** | | |
| `PORT` | `8080` | HTTP port. |
| `PUBLIC_BASE_URL` | `http://localhost:8080` | Public URL of this service, used in SMS download links. |
| `ERROR_DOCS_URL` | `https://alee-ibrahim.github.io/relayboss/errors.html` | Error catalogue that problem `type` URLs point at (`<url>#<code>`). |
| `DATABASE_URL` | — | Postgres connection string (required). |
| `SIGNING_SECRET` | — | 32+ random characters; signs download links (required). |
| `MIGRATE_ON_START` | `true` | `false` = run `node dist/cli.mjs migrate` as a separate step. |
| `RELAYBOSS_WORKERS` | `true` | `false` turns the queue workers off in this replica. |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error`. |
| **Routing** | | |
| `DEFAULT_COUNTRY_CODE` | `960` | Country code added to local numbers. |
| `LOCAL_NUMBER_LENGTH` | `7` | Length of a local number without country code. |
| `WHATSAPP_LOOKUP_TTL_DAYS` | `30` | How long "on WhatsApp?" lookups are cached. |
| `SMS_FALLBACK_MINUTES` | `10` | Auto mode: send SMS if WhatsApp is not delivered within this time. |
| `SMS_MAX_SEGMENTS` | `3` | Longer SMS are rejected with `422 sms_too_long`. |
| **Attachments** | | |
| `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET` | —, `us-east-1`, `relayboss` | Any S3-compatible store. |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | — | Bucket credentials. |
| `S3_FORCE_PATH_STYLE` | `true` | Path-style URLs (most self-hosted stores). |
| `ATTACHMENT_RETENTION_DAYS` | `30` | Files are deleted after this; the log keeps name, hash and size. |
| `DOWNLOAD_LINK_DAYS` | `7` | Lifetime of signed download links in SMS. |
| `ATTACHMENT_MAX_BYTES` | `26214400` | Upload limit (25 MiB). |
| `ATTACHMENT_URL_ALLOWED_HOSTS` | empty | Hosts attachments may be fetched from by URL (`*.example.com` allowed). Empty = disabled. |
| **Providers** | | |
| `WHATSAPP_PROVIDER` | `none` | `evolution`, `meta`, `none` — see [Providers](#providers). |
| `SMS_PROVIDER` | `none` | `msgowl`, `none`. |
| `EMAIL_PROVIDER` | `none` | `cloudflare`, `none`. |
| `SMS_BALANCE_ALERT_BELOW` | `0` | Alert operators when the SMS balance drops below this (hourly check). `0` = off. |
| `ALERT_WEBHOOK_URL` | empty | Receives operator alerts as JSON (balance low, credentials rejected, account restricted, WhatsApp instance disconnected/reconnected). |
| **Admin** | | |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID` | — | OIDC provider with discovery; a public SPA client with redirect URI `https://<host>/`. |
| `OIDC_AUDIENCE` | `OIDC_CLIENT_ID` | Expected token audience. |
| `OIDC_SCOPES` | `openid profile email` | Requested scopes. |
| `OIDC_ADMIN_CLAIM`, `OIDC_ADMIN_VALUE` | `groups`, empty | Claim and value an admin must have. Empty value = any signed-in user. |
| `ADMIN_AUTH_DISABLED` | `false` | Local development only. |
| `ADMIN_TOKEN_MAX_DAYS` | `90` | Longest lifetime of an admin token. |
| **Error tracking** (optional) | | |
| `SENTRY_DSN` | empty | Any Sentry-compatible server (Sentry, GlitchTip). Empty = off. |
| `SENTRY_ENVIRONMENT`, `SENTRY_TRACES_SAMPLE_RATE` | `production`, `0` | Environment name and trace sampling. |

Error reports never include request bodies, headers, cookies or user identity; e-mail addresses, phone numbers,
tokens and keys are redacted.

## Providers

| Channel | Provider | `*_PROVIDER` | Settings | Delivery status |
| --- | --- | --- | --- | --- |
| WhatsApp | [Evolution API](https://github.com/EvolutionAPI/evolution-api) (self-hosted WhatsApp Web bridge) | `evolution` | `EVOLUTION_BASE_URL`, `EVOLUTION_API_KEY`, `EVOLUTION_INSTANCE`, `EVOLUTION_WEBHOOK_TOKEN` | Webhook (`MESSAGES_UPDATE`, `CONNECTION_UPDATE`) |
| WhatsApp | [Meta WhatsApp Cloud API](https://developers.facebook.com/docs/whatsapp/cloud-api) | `meta` | `META_ACCESS_TOKEN`, `META_PHONE_NUMBER_ID`, `META_API_VERSION`, `META_APP_SECRET`, `META_VERIFY_TOKEN` | Webhook (`messages`), signature-checked |
| SMS | [MsgOwl](https://msgowl.com/docs) | `msgowl` | `MSGOWL_ACCESS_KEY`, `MSGOWL_SENDER_ID`, `MSGOWL_SENDS_PER_MINUTE` | Polled every minute |
| Email | [Cloudflare Email Service](https://developers.cloudflare.com/email-service/) | `cloudflare` | `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`, `EMAIL_FROM`, `EMAIL_REPLY_TO`, `EMAIL_ALLOWED_DOMAINS` | `sent` on accept |

<details>
<summary><b>Provider notes</b></summary>

- **Evolution API:** point the instance webhook (events `MESSAGES_UPDATE` and `CONNECTION_UPDATE`) at
  `/webhooks/evolution?token=<EVOLUTION_WEBHOOK_TOKEN>` on an internal address. Lookups tell RelayBoss whether a
  number is on WhatsApp. RelayBoss records each instance's session state (`open` / `connecting` / `close`, the
  close reason such as `logged_out`, and since when) and also checks it every 5 minutes in case a webhook was missed.
  When an instance closes, operators get one `whatsapp.disconnected` alert per incident and a `whatsapp.reconnected`
  notice when it is back; meanwhile auto routing sends SMS instead of WhatsApp
  (`reason_code: whatsapp_disconnected`). The Meta Cloud API has no equivalent session state, so this is Evolution only.
- **Meta Cloud API:** subscribe the app's webhook to `messages` at `https://<public host>/webhooks/meta`;
  `META_APP_SECRET` verifies `X-Hub-Signature-256`. Business-initiated messages need an approved template: set
  the Meta template name, language and parameter order on the WhatsApp variant.
- **MsgOwl:** no delivery webhook, so RelayBoss polls each message. Sends are throttled under MsgOwl's 50
  requests/minute limit, and a `429` is retried after its `Retry-After`.
- **Cloudflare Email Service:** REST API with an `Email Sending` API token, on a domain set up for Email Sending.
  `EMAIL_FROM` (`Name <address>` allowed) is the fallback sender. Messages are capped at 25 MiB including attachments.

New providers are adapters in [`packages/providers`](packages/providers/src) — contributions welcome.

</details>

## Admin UI

The admin UI is served by the same container at `/` and signs in with any OIDC provider (Entra ID, Keycloak,
Authentik, ...):

| Page | What you can do |
| --- | --- |
| Message log | Search messages and follow each delivery, its provider id, fallback and errors. |
| Templates | Edit WhatsApp / SMS / email variants per language and preview them. |
| Apps & keys | Apps, their senders, status webhooks and scoped API keys. |
| Opt-outs | Phone numbers and email addresses that must not be contacted. |
| Agents & audit | Admin tokens for AI agents and scripts, and the audit log of every admin change. |
| WhatsApp | Provider connection status, and per instance: state, close reason, since when, last check; a banner while one is down. |

## AI agents: admin tokens and MCP

A signed-in admin can create **admin tokens** (`rba_…`, page *Agents & audit*) for AI agents and scripts. Tokens
are stored hashed, expire (at most `ADMIN_TOKEN_MAX_DAYS`) and can be revoked.

| Scope | Allows |
| --- | --- |
| `admin:read` | message log and delivery status, templates, apps and senders, opt-outs, audit log, WhatsApp connection status |
| `admin:write` | edit templates and senders, add/remove opt-outs, send test messages |

Tokens can never create API keys, apps or other admin tokens. Every token request goes to the audit log.

`POST /mcp` is a stateless [Model Context Protocol](https://modelcontextprotocol.io) endpoint (Streamable HTTP)
authenticated with an admin token. Tools: `search_messages`, `get_message`, `list_templates`, `get_template`,
`update_template`, `list_apps`, `whatsapp_status`, `add_opt_out`, `remove_opt_out`, `send_test_message` — a token only sees the
tools its scopes allow.

```json
{ "mcpServers": { "relayboss": { "type": "http", "url": "https://relayboss.example.com/mcp",
  "headers": { "Authorization": "Bearer rba_..." } } } }
```

## Dhivehi and right-to-left

RelayBoss was built for a Dhivehi-speaking audience, so Thaana is a first-class language, not an afterthought:

- every template variant exists in Dhivehi (`dv`) and English (`en`), chosen per message with `lang`;
- Dhivehi emails are rendered right-to-left with a larger (about 1.3×) font for readability;
- SMS length accounting knows Thaana is UCS-2 (70 characters per SMS);
- the admin template editor and preview render Dhivehi right-to-left.

Phone numbers default to the Maldives (`DEFAULT_COUNTRY_CODE=960`, 7-digit local numbers); change both for
other countries.

## Security model

| Credential | Prefix | Used for | Limits |
| --- | --- | --- | --- |
| App API key | `rb_<app>_…` | `/v1/*` | Scopes `messages:send`, `messages:read`, `attachments:write`; optional channel list; per-app senders and templates. Missing scope → `403 insufficient_scope`, channel → `403 channel_not_allowed`. |
| Admin session | OIDC token | Admin UI, `/admin/api/*` | Must carry `OIDC_ADMIN_CLAIM` = `OIDC_ADMIN_VALUE`. |
| Admin token | `rba_…` | `/admin/api/*`, `/mcp` | `admin:read` / `admin:write`, expiring, revocable, audited; cannot mint credentials. |

Keys and tokens are stored hashed and shown once. Status webhooks to apps are signed (HMAC-SHA256), inbound
provider webhooks are verified (Meta signature, Evolution shared token), and download links are signed and expire.

**Exposure.** Only two routes need to be reachable from the internet:

- `GET /d/{token}` — signed, expiring attachment downloads linked from SMS;
- `GET|POST /webhooks/meta` — Meta webhooks (signature-checked).

Keep `/v1/*`, `/admin/*`, `/mcp`, `/webhooks/evolution`, `/docs` and `/openapi.json` on your internal network.

To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Running in production

- **Image:** `ghcr.io/alee-ibrahim/relayboss:<version>` (linux/amd64), scanned with Trivy, signed with cosign,
  with SBOM and provenance attestations.
- **Migrations** run at startup by default. To run them as a separate step (init container or job), use
  `node dist/cli.mjs migrate` and set `MIGRATE_ON_START=false`. Migrations hold a Postgres advisory lock, so
  replicas can start together.
- **Replicas:** the API is stateless; set `RELAYBOSS_WORKERS=false` to run API-only replicas.
- **Attachment storage:** a daily job deletes expired blobs. A bucket lifecycle rule that expires objects after
  `ATTACHMENT_RETENTION_DAYS` is a safe backstop.
- **Health:** `GET /healthz`.

## Development

pnpm monorepo:

```
apps/api            Hono + zod-openapi API, pg-boss workers, Drizzle schema + migrations, MCP endpoint
apps/admin          React + Vite + shadcn/ui admin UI (hono/client typed RPC)
packages/providers  WhatsApp / SMS / email provider adapters
packages/shared     Routing, templates, SMS length, phone numbers
```

`pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`. After changing `apps/api/src/db/schema.ts`, run
`pnpm db:generate` and commit the new migration.

## Roadmap

Planned work — Meta template media, email bounce events, scheduled and bulk sends, quiet hours, metrics, a Helm
chart and more — is tracked in [ROADMAP.md](ROADMAP.md).

## Contributing

Issues and pull requests are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md) and the
[Code of Conduct](CODE_OF_CONDUCT.md) first.

## License

[Apache-2.0](LICENSE)
