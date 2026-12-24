<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.svg">
  <img alt="RelayBoss" src="docs/assets/logo.svg" width="360">
</picture>

**One API for WhatsApp, SMS, email and web push notifications — self-hosted, with automatic fallback.**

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
WhatsApp bridge, SMS client, email setup and retry logic — and nobody can say what was sent to whom.

RelayBoss is that shared service. Your apps call **one HTTP API**; RelayBoss picks the channel — WhatsApp, SMS or
email — relays the content your app sends (in a clean, unbranded email layout when you send plain text or Markdown), falls
back to SMS when WhatsApp does not deliver, and keeps an audit log of everything. It runs as a single container next to Postgres and any
S3-compatible store.

> **Status:** early MVP. See the [roadmap](ROADMAP.md) for what is next.

## Features

<table>
<tr>
<td width="50%" valign="top">

**Smart routing** — `channels: "auto"` sends WhatsApp first and falls back to SMS if it is not delivered in
time; email goes out alongside when the message has a subject. Or force specific channels.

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

**Your content, every channel** — send `text` once, override it per channel (`sms`, `whatsapp`), and send email as
your own `html` or as `text`/Markdown in a [React Email](https://react.email) layout with no RelayBoss branding (header and footer are yours to set). Dhivehi is
detected and set right-to-left with Thaana fonts.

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

**Admin UI** — React + [shadcn/ui](https://ui.shadcn.com) behind any OIDC provider: message log with the
content as sent, analytics and per-delivery costs, apps and keys, opt-outs, WhatsApp status, admin tokens and audit log.

</td>
<td valign="top">

**Built for AI agents** — scoped, expiring admin tokens and a [Model Context Protocol](https://modelcontextprotocol.io)
endpoint, so agents can search the log, read analytics and costs, and send tests.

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
    A --> E{Email address and<br/>subject?}
    E -- yes --> EM[Send email too]
```

| Situation | What is sent |
| --- | --- |
| Phone known to be on WhatsApp, or not yet checked | WhatsApp. If it is not **delivered** within `SMS_FALLBACK_MINUTES` (default 10), or the provider reports a failure, the same message goes out by SMS. |
| Phone known **not** to be on WhatsApp | SMS straight away. |
| WhatsApp instance disconnected (Evolution) | SMS straight away while it is down (WhatsApp is still queued if SMS cannot be used). |
| Email address given (the content needs a `subject`) | Email as well. |
| Recipient opted out of a channel (for this app or every app) | Nothing on that channel (`skipped: opted_out`); auto mode uses the next allowed channel, e.g. opted out of WhatsApp → SMS. |

- WhatsApp lookups (Evolution) are cached for `WHATSAPP_LOOKUP_TTL_DAYS` (default 30). The Meta Cloud API has no
  lookup: an "undeliverable" error marks the number as not on WhatsApp and triggers the SMS fallback.
- **WhatsApp confirmed.** Some phones get WhatsApp messages but never send delivery receipts, so every message to
  them also goes out by SMS after `SMS_FALLBACK_MINUTES`. An admin can tick *WhatsApp confirmed* on that
  [contact](#contacts) (admin UI *Contacts*, `PATCH /admin/api/contacts/{id}` with `whatsapp_confirmed`,
  `PUT /admin/api/contacts/{phone}/whatsapp-confirmed`, or the MCP tool `set_whatsapp_confirmed`; ticking a number
  that is not a contact yet adds it): WhatsApp messages the server accepted then get no missing-receipt SMS, including ones
  already waiting for it (the timeline says "backup SMS skipped"). A failed WhatsApp send, or a number not on
  WhatsApp, still falls back to SMS. RelayBoss never sets the flag by itself; who changed it and when is kept.
- Every send response explains the decision per channel in `plan` (`send`, `fallback` or `skip`, with a reason
  such as "The number is on WhatsApp (checked 2026-12-05)." or "No email address given."). Channels the API key
  may not use, or with no provider configured, are routed around.
- Apps can force channels, e.g. `"channels": ["sms"]` or `["whatsapp", "email"]`. A forced channel that cannot be
  used (no address, opted out, no provider) is recorded as `skipped` with the reason. Forced channels have
  no fallback.
- SMS length is checked before queueing: GSM-7 fits 160 characters per SMS (153 per part when split); anything else,
  including all Thaana, is UCS-2 with 70 (67). Messages over `SMS_MAX_SEGMENTS` are rejected with `422 sms_too_long`.
- RelayBoss relays what the app sends and does not second-guess the provider. With `WHATSAPP_PROVIDER=meta`, WhatsApp
  gets the app's own approved template when it gives `whatsapp.meta.template`, else the text. If Meta refuses (no reply
  from the recipient in 24 hours → `whatsapp_template_required`; template unknown, unapproved or with the wrong
  parameters → `whatsapp_template_invalid`), the delivery fails without retries, the SMS fallback goes out at once,
  and the plan's SMS entry says why (`reason_code: whatsapp_failed`, `whatsapp_error`). Evolution ignores
  `whatsapp.meta` and sends the text.

### Opt-outs

An opt-out stops messages to a phone number or email address. Each one has a scope:

| App | Channel | Effect |
| --- | --- | --- |
| one app | one channel (`whatsapp` or `sms`) | That app does not use that channel for them; auto mode uses the next one (WhatsApp → SMS; SMS opted out → WhatsApp without the SMS fallback). |
| one app | every channel | That app does not message them at all (WhatsApp and SMS for a phone, email for an address). |
| every app | one / every channel | The same, for all apps. Only admins add these. |

- Apps manage their own opt-outs with `GET/POST /v1/opt-outs` and `DELETE /v1/opt-outs/{id}` (key scopes
  `opt-outs:read`, `opt-outs:write`), e.g. when a user turns WhatsApp off in the app's settings. Adding the same
  opt-out twice returns the existing one. Admins manage all of them on the *Opt-outs* page, the admin API and MCP.
- Opt-outs are checked when a message is accepted and again just before each delivery, so a queued delivery (or a
  later SMS fallback) to someone who has just opted out is skipped with `opted_out`. A message whose every channel is
  opted out ends `skipped`; nothing is retried.
- Per app, an admin chooses which channels recipients may opt out of (app page, *Opt-outs*). A channel that is not
  allowed — e.g. SMS for one-time codes or security alerts — ignores every opt-out for that app (its own and global
  ones), and the app gets `409 opt_out_locked` if it tries to add one. By default all channels can be opted out of.
- RelayBoss has no public unsubscribe page or SMS STOP handling: the app records the opt-out through the API (an
  email footer can link to the app's own unsubscribe page).

```bash
curl -X POST https://relayboss.example.com/v1/opt-outs \
  -H "Authorization: Bearer $RELAYBOSS_KEY" -H "Content-Type: application/json" \
  -d '{"kind": "phone", "value": "+1 202 555 0101", "channel": "whatsapp", "reason": "Turned off WhatsApp alerts"}'
```

### Contacts

The admin's address book: a name, a phone number and/or an email address (normalised; each belongs to one contact
only), organisation, notes and an optional Microsoft Entra ID object id (`entra_oid`, a GUID; stored lower case,
unique). Apps send to plain numbers and addresses, or to a person by Entra object id (below).

- The message log shows the contact's name next to a recipient that matches a contact's phone or email.
- The *Opt-outs* page (and `GET /admin/api/opt-outs`, MCP `list_opt_outs`) shows the contact with the opted-out
  number or address, and searches contact names; a number with no contact can be added to contacts from there.
  `/v1/opt-outs` never includes contacts: apps don't see the address book.
- A contact's page shows its details, the last WhatsApp lookup of its number, the *WhatsApp confirmed* tick, its
  opt-outs (every app and channel, added and removed right there) and its latest messages. With an Entra object id it
  also shows the person's push devices (an admin can remove one) and their notification inbox, read only.
- Deleting a contact keeps the opt-outs of its number and address (they belong to the recipient) but drops
  *WhatsApp confirmed*, so the number gets backup SMS again.
- Admin API: `GET/POST /admin/api/contacts`, `GET/PATCH/DELETE /admin/api/contacts/{id}`,
  `GET /admin/api/contacts/{id}/devices`, `DELETE /admin/api/contacts/{id}/devices/{deviceId}`,
  `GET /admin/api/contacts/{id}/inbox`; MCP: `list_contacts`,
  `get_contact`, `create_contact`, `update_contact`, `delete_contact`, `set_whatsapp_confirmed`.
- **Sending to a person:** `"to": { "user": "<Entra object id>" }` on `POST /v1/messages` sends to the phone number
  and email address of the contact with that id; routing, opt-outs and `channels` work exactly as if the app had given
  them. A `to.phone` or `to.email` next to `to.user` takes the place of the contact's own. No contact with the id is
  `422 unknown_user` (unless the person has a registered push device: then push only; `POST /v1/notifications`
  accepts them anyway for the inbox). The message shows the id as
  `to.user`. A person with registered push devices also gets a push notification on each of them (see
  [Push notifications](#push-notifications)). Apps never read the address book itself.
- Set the id with `entra_oid` on `POST/PATCH /admin/api/contacts` or MCP `create_contact` / `update_contact`
  (`""` clears it); find a contact by it with `GET /admin/api/contacts?entra_oid=` or MCP `list_contacts`, or
  paste it into the *Contacts* search. The message log search finds messages sent to it.
- WhatsApp lookups stay a separate cache (`whatsapp_contacts`); a number shows up as a contact only when an admin
  adds it. Upgrading from 0.6 moves every number someone ticked or unticked *WhatsApp confirmed* on into contacts
  (without a name).

### Push notifications

Web Push (VAPID) to people's browsers and installed web apps, addressed by Entra object id. One app, the **front
app** people install (for example a launcher or portal app), owns the service worker and registers each person's devices with
RelayBoss server to server; every other app just sends with `to.user`.

- Set `PUSH_PROVIDER=webpush` and a VAPID key pair (`VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`; make
  one with `pnpm dlx web-push generate-vapid-keys`). Keep the private key in your secret store. The pods need
  egress to the push services (`fcm.googleapis.com`, `*.push.apple.com`, `updates.push.services.mozilla.com`,
  `*.notify.windows.com`); `PUSH_ENDPOINT_ALLOWED_HOSTS` limits where RelayBoss will POST.
- The front app's API key needs the `inbox:proxy` scope (never given by default). It calls
  `GET /v1/push/public-key`, `POST /v1/devices` (`{ user, endpoint, keys, label }` from `PushSubscription.toJSON()`),
  `GET /v1/devices?user=`, `DELETE /v1/devices/{id}` and `POST /v1/devices/unregister` (`{ endpoint }`).
- A send with `to.user` and `channels: "auto"` adds a `push` delivery when the person has devices (plan reason
  `push_devices`, else `no_push_device`); `channels: ["push"]` sends push only. One delivery goes to every device:
  `sent` when any push service accepted it. Devices the push service reports gone (404/410) are deleted.
- `content.push` sets `title` (default: `subject`, else the app's name), `text` (default: `text`), `link` (opened on
  tap) and `tag` (newer notifications with the same tag replace older ones). Push is free and not in cost reports;
  opt-outs do not apply (removing the device is how a person stops it).

### Notifications and the inbox

`POST /v1/notifications` sends to a person by Entra object id and puts the notification in their **inbox**, which the
front app shows. Any app with `messages:send` can send:

```json
{
  "to": { "user": "3f1c2b9e-0000-4000-8000-0000000000c1" },
  "approval": false,
  "kind": "ticket_updated",
  "title": "Ticket updated",
  "text": "Ticket 42 was updated: the printer on floor 2 is fixed.",
  "link": "https://helpdesk.example.com/tickets/42",
  "group": "ticket-42"
}
```

- `approval: false` (default): push and inbox only, **never WhatsApp**. `approval: true` (someone is waiting for this
  person): WhatsApp with the usual SMS fallback, push with urgency high, and the inbox. Never email.
- The inbox item is always created: a person with no push device, no contact, or (for an approval) no phone still
  gets it, with `202` and those channels `skipped` (`no_push_device`, `no_contact`, `no_address`). Unlike
  `POST /v1/messages`, an unknown person is not `422 unknown_user` here.
- `link` must be on the sending app's **link origin** (`https://helpdesk.example.com`), set by an admin on the app
  (General card, or `linkOrigin` on `PATCH /admin/api/apps/{id}`); otherwise `422 link_not_allowed`.
- `sensitive: true` keeps the title and text off the lock screen: the push says only "New item in <app>".
- The sending app marks its notification read when the person acts in the app itself:
  `POST /v1/notifications/{id}/read` (`messages:send`). `GET /v1/notifications/{id}` (`messages:read`) reads it back.
- Chat-style apps that send one notification per message with the same `group` (e.g. `conversation-42`) mark the
  whole conversation read in one call when the person reads it in the app: `POST /v1/notifications/read` with
  `{ "user", "group" }` (`messages:send`, only the calling app's items) answers `{ "marked": n }`
  (client: `markNotificationsRead({ user, group })`).
- The front app (`inbox:proxy`) reads and marks the inbox for the signed-in person: `GET /v1/inbox?user=` (cursor,
  `unread_count` for the badge, filters `unread`, `app`, `approval`), `POST /v1/inbox/{id}/read` and
  `POST /v1/inbox/read-all`. It gets signed `inbox.created` and `inbox.read` webhooks at its status webhook URL.
- Inbox items keep their title and text for `MESSAGE_CONTENT_RETENTION_DAYS` (90 by default); then they show as
  removed.

The full contract for the front app (devices, sends, inbox, what the service worker receives) is in
[docs/push-api.md](docs/push-api.md).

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
    "to": { "phone": "+1 202 555 0101", "email": "agent@example.com" },
    "content": {
      "subject": "Ticket #1042 updated",
      "text": "Alex replied to ticket #1042.",
      "sms": "Alex replied to #1042."
    },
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
  "subject": "Ticket #1042 updated",
  "status": "queued",
  "to": { "phone": "12025550101", "email": "agent@example.com", "user": null },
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

**Content.** `content.text` is required and is the fallback everywhere:

| Field | Used for |
| --- | --- |
| `text` | WhatsApp and SMS unless overridden; the email body (in the layout) when there is no `html`/`markdown`; always the email's plain-text part. |
| `sms`, `whatsapp` | That channel's own text. WhatsApp formatting (`*bold*`, `_italic_`) passes through. |

**Meta templates.** With the Meta Cloud API, free-form text only reaches people who replied in the last 24 hours;
outside that, Meta needs an approved template. Put Meta's own
[template object](https://developers.facebook.com/docs/whatsapp/cloud-api/reference/messages#template-object) in
`whatsapp.meta.template` (next to `content`) and RelayBoss sends it to Meta unchanged instead of the WhatsApp text.
It is only checked for shape (`name`, `language.code`, each component's `type`); Meta decides the rest. SMS and email
still use `content`, and Evolution ignores it.

```json
{
  "to": { "phone": "+1 202 555 0101" },
  "content": { "text": "Alex replied to ticket #1042." },
  "whatsapp": {
    "meta": {
      "template": {
        "name": "ticket_updated",
        "language": { "code": "en" },
        "components": [
          { "type": "body", "parameters": [{ "type": "text", "text": "Alex" }, { "type": "text", "text": "#1042" }] }
        ]
      }
    }
  }
}
```
| `subject` | Email subject. Required when the message goes out by email (`422 invalid_content` otherwise). |
| `html` | Your own email HTML, relayed as is after sanitizing (scripts, event handlers, forms, `javascript:` links removed; 200 KB max). |
| `markdown` | Email body as Markdown, rendered in the built-in layout. |
| `email.layout` | Your header, footer and inbox preheader around a `text`/`markdown` email, or `false` for no layout (see below). |

RelayBoss relays; branding is the app's decision. `text` and `markdown` emails are rendered in a clean
[React Email](https://react.email) layout that adds **no header and no footer**: a plain white page with one centred
column, and a dark version for mail apps that support it. Direction is set per paragraph, heading, list item and table
cell: Dhivehi blocks (mostly Thaana) are right to left with Thaana fonts about 1.2× the English size, so mixed English
and Dhivehi emails read correctly; the whole email is right to left when the content is mainly Dhivehi. The inbox
preview is the first line of `text`.

**Thaana web font.** A layout email that contains Dhivehi links a web-font stylesheet, by default Faruma (regular)
from [fonts.mv](https://fonts.mv) (free Dhivehi web fonts; `subset=thaana`, so only Thaana letters use it). The Thaana
font stack is `Faruma, 'Noto Sans Thaana', sans-serif`: Faruma, then the device's own default Thaana font (no other
named fonts, which would override a good system default with a worse one). Only mail apps that load web fonts use the
linked font (Apple Mail and iOS Mail, some others); Outlook and Gmail ignore it and use an installed Faruma or the
device's default Thaana font. Set `EMAIL_THAANA_FONT_CSS` to another `https` stylesheet (for
example your own copy) or to an empty value to link none. English-only emails link nothing. The fonts keep their
own licences: fonts.mv lists Faruma's as unspecified (it is the long-standing official Maldivian font, served free by
fonts.mv); check the licence of any font before pointing the setting elsewhere.

An app that wants a header or footer passes it per message (`html` is always relayed unchanged):

```json
"content": {
  "subject": "Your receipt",
  "text": "Thanks for your order 4711.",
  "markdown": "Thanks for your order **4711**.",
  "email": {
    "layout": {
      "header": { "name": "Example Shop", "logoUrl": "https://shop.example.com/logo.png", "href": "https://shop.example.com" },
      "footer": "Example Shop, Male · [Unsubscribe](https://shop.example.com/u)",
      "preheader": "Receipt for order 4711"
    }
  }
}
```

`header.logoUrl` (https, at most 160 × 32 px) is shown instead of `header.name`; `footer` is Markdown, small and
muted below a hairline. An admin can set a default header and footer per app (Apps page); a message's `email.layout`
overrides it field by field (`"header": null` removes the default header). `"layout": false` sends no layout at all:
Markdown as its plain HTML, `text` as a text-only email.

To build your own HTML with the same components, use
[`packages/email`](packages/email/src/index.ts) (`@relayboss/email`: `EmailLayout`, `EmailButton`, `TextBody`, `styleEmailHtml`, `renderEmail`, and
every React Email component) and send the result as `content.html`:

```tsx
import { EmailLayout, Heading, Text, render } from "@relayboss/email";

const html = await render(
  <EmailLayout header={{ name: "Example Shop", href: "https://shop.example.com" }}>
    <Heading>Your order has shipped</Heading>
    <Text>Order 4711 is on its way.</Text>
  </EmailLayout>,
);
await rb.sendMessage({ to: { email: "someone@example.com" }, content: { subject: "Shipped", text: "Order 4711 is on its way.", html } });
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
    { to: { phone: "+1 202 555 0101" }, content: { text: "Alex replied to ticket #1042." } },
    { idempotencyKey: "ticket-1042-reply" },
  );
  console.log(message.status, message.plan.map((p) => `${p.channel}: ${p.decision} (${p.reason})`));
} catch (err) {
  if (err instanceof RelayBossError) console.error(err.code, err.problem.detail, err.hint, err.requestId);
}
```

**Attachments** — upload a file (or let RelayBoss fetch a URL), then pass its id in `attachments`:

```sh
curl -X POST http://localhost:8080/v1/attachments -H "Authorization: Bearer rb_helpdesk_..." -F file=@report.pdf

# fetch by URL (the host must be in ATTACHMENT_URL_ALLOWED_HOSTS):
curl -X POST http://localhost:8080/v1/attachments -H "Authorization: Bearer rb_helpdesk_..." \
  -H "Content-Type: application/json" -d '{"url": "https://files.example.com/report.pdf"}'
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
{ "to": { "email": "staff@example.com" }, "content": { "subject": "Payslip", "text": "Your payslip is ready." }, "from": { "email": "hr@example.com" } }
```

A `from` that is not on the app's list is refused with `403 sender_not_allowed`. Order: request `from`, app
default, then the global `EMAIL_FROM` /
`MSGOWL_SENDER_ID` / WhatsApp settings.

</details>

<details>
<summary><b>Status webhooks to your app</b></summary>

Give an app a status webhook URL and RelayBoss POSTs an event for every channel change: `message.sent`,
`message.delivered`, `message.read`, `message.failed`, `message.fallback` (the front app also gets `inbox.created` and
`inbox.read`, see [Notifications and the inbox](#notifications-and-the-inbox)). Every message event has the same
shape, and `data.message` is exactly what `GET /v1/messages/{id}` returns:

```json
{ "id": "evt_…", "object": "event", "type": "message.delivered", "created_at": "…",
  "data": { "channel": { "id": "…", "channel": "whatsapp", "status": "delivered", "…": "…" },
            "message": { "id": "…", "status": "delivered", "plan": [], "channels": [] } } }
```

Headers: `RelayBoss-Event-Id`, `RelayBoss-Event-Type`, `RelayBoss-Timestamp` and
`RelayBoss-Signature: t=<unix>,v1=<hex>`, where `v1` is HMAC-SHA256 of `"<t>.<raw body>"` with the app's webhook
secret (shown once when the app is created or the secret is rotated). Check it in constant time, reject timestamps
more than 5 minutes off, and deduplicate on the event `id` — or use `verifyWebhook(secret, rawBody, signatureHeader)`
from `@relayboss/client`. 5xx/timeouts are retried with backoff (up to 8 times, same event id; other 4xx 3 times).
Details in
[docs/errors.md](docs/errors.md#status-webhooks).

Webhook URLs must be `https://`. **Send test** on the app's page POSTs a signed
`{ "id": "evt_…", "object": "event", "type": "ping", "created_at": "…", "data": { "app": "<app id>" } }` once (no
retries) and shows the status code your endpoint answered; answer `2xx` and ignore it.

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
| `PUSH_PROVIDER` | `none` | `webpush`, `none` — see [Push notifications](#push-notifications). |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | — | Web Push key pair, base64url (`pnpm dlx web-push generate-vapid-keys`). Required with `webpush`; the private key is a secret. Changing it invalidates every registered device (the front app resubscribes). |
| `VAPID_SUBJECT` | — | Operator contact for the push services: `mailto:ops@example.com` or an https URL. Required with `webpush`. |
| `PUSH_TTL_SECONDS` | `86400` | How long a push service keeps a notification for an offline device. |
| `PUSH_ENDPOINT_ALLOWED_HOSTS` | Google, Apple, Mozilla, Microsoft push hosts | Hosts device endpoints may point at, comma-separated (`*.example.com` for subdomains, `*` for any https host). |
| `MSGOWL_BALANCE_UNIT` | `credits` | What MsgOwl's balance is: `credits` (SMS credits left, one per segment sent) or `currency` (money in `COST_SMS_CURRENCY`). See [SMS credits](#sms-credits). |
| `SMS_BALANCE_ALERT_BELOW` | `0` | Alert operators when the SMS balance drops below this, in `MSGOWL_BALANCE_UNIT` (e.g. `20000` credits; hourly check, which also feeds days left on *Costs*). `0` = no alert. |
| `SMS_BALANCE_ALERT_DAYS` | `14` | Also alert when the balance runs out in fewer than this many days at the account's burn rate (balance drop over the last 7 days, every system sharing the account). `0` = no alert. |
| **Cost** | | Defaults of the rate table; an admin can change them on the *Cost rates* page. See [Cost tracking](#cost-tracking). |
| `COST_DISPLAY_CURRENCY` | `MVR` | Currency analytics and the CSV export add costs up in. |
| `COST_FX_RATES` | `USD=15.42` | Display-currency units per 1 unit of each other currency, comma-separated (`USD=15.42,EUR=16.6`). |
| `COST_SMS_PER_SEGMENT`, `COST_SMS_CURRENCY` | `0.2`, `MVR` | Price of one SMS segment. Set your MsgOwl rate. |
| `COST_WHATSAPP_EVOLUTION_PER_MESSAGE`, `COST_WHATSAPP_EVOLUTION_CURRENCY` | `0`, `USD` | Evolution (WhatsApp Web) has no per-message charge. |
| `COST_META_MARKETING`, `COST_META_UTILITY`, `COST_META_AUTHENTICATION`, `COST_META_SERVICE`, `COST_META_CURRENCY` | `0` each, `USD` | Meta price per billable message by pricing category (your market's rate card). |
| `COST_EMAIL_PER_1000`, `COST_EMAIL_FREE_PER_MONTH`, `COST_EMAIL_CURRENCY` | `0.35`, `3000`, `USD` | Cloudflare Email Service: price per 1,000 after the free emails of each calendar month (UTC). |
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
| Push | [Web Push](https://www.rfc-editor.org/rfc/rfc8030) with VAPID, via [`web-push`](https://github.com/web-push-libs/web-push) | `webpush` (`PUSH_PROVIDER`) | `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`, `PUSH_TTL_SECONDS`, `PUSH_ENDPOINT_ALLOWED_HOSTS` | `sent` when the push service accepts it |
| Email | [Cloudflare Email Service](https://developers.cloudflare.com/email-service/) | `cloudflare` | `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`, `EMAIL_FROM`, `EMAIL_REPLY_TO`, `EMAIL_ALLOWED_DOMAINS`; events: `CLOUDFLARE_EMAIL_EVENTS_QUEUE_ID`, `CLOUDFLARE_QUEUES_API_TOKEN` | `sent` on accept; delivered/bounced from Email Sending events (Queues pull, every minute) |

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
  `META_APP_SECRET` verifies `X-Hub-Signature-256`. Messages go out as the app sent them: its `whatsapp.meta.template`
  when given, else the text; Meta's refusals become `whatsapp_template_required` / `whatsapp_template_invalid` and the
  SMS fallback (see [Meta templates](#api-examples) and [How routing works](#how-routing-works)).
- **MsgOwl:** no delivery webhook, so RelayBoss polls each message. Sends are throttled under MsgOwl's 50
  requests/minute limit, and a `429` is retried after its `Retry-After`.
- **Cloudflare Email Service:** REST API with an `Email Sending` API token, on a domain set up for Email Sending.
  `EMAIL_FROM` (`Name <address>` allowed) is the fallback sender. Messages are capped at 25 MiB including attachments.
  Without delivery events an email stays `sent` (accepted by Cloudflare) for good. With them it moves on:
  1. Create a queue and let RelayBoss pull from it: `wrangler queues create relayboss-email-events`, then
     `wrangler queues consumer http add relayboss-email-events`.
  2. Subscribe the queue to Email Sending events for the sending domain (dashboard: Queues, the queue,
     Subscriptions; or `wrangler queues subscription create relayboss-email-events --source email.sending
     --zone-id <zone id> --domain <sending domain> --events message.delivered,message.deferred,message.bounced,message.failed,message.rejected,message.complained`).
  3. Create an API token with **Queues Read** and **Queues Write** on the account (acknowledging a message changes
     the queue) and set `CLOUDFLARE_EMAIL_EVENTS_QUEUE_ID` (the queue id) and `CLOUDFLARE_QUEUES_API_TOKEN`.

  A pg-boss job pulls the queue every minute (batches of 100), matches each event on the Cloudflare message id the
  send returned, and acknowledges it: `message.delivered` → `delivered` (time to deliver from the event time),
  `message.bounced` → `failed` (`recipient_bounced`, or `recipient_unreachable` after soft-bounce retries ran out),
  `message.rejected` → `failed` (`recipient_suppressed` or `content_rejected`), `message.failed` → `failed`
  (`delivery_failed`); `message.deferred` (still retrying) and `message.complained` (spam report) are recorded on the
  delivery without changing its status. Events for a message RelayBoss does not know yet are put back for a few
  minutes, then dropped. Cloudflare only publishes these events for domains with Email Sending enabled.

New providers are adapters in [`packages/providers`](packages/providers/src) — contributions welcome.

</details>

## Admin UI

The admin UI is served by the same container at `/` and signs in with any OIDC provider (Entra ID, Keycloak,
Authentik, ...):

| Page | What you can do |
| --- | --- |
| Message log | Search messages and follow each delivery, its provider id, fallback, errors and cost. |
| Overview | Today since midnight in your time zone against yesterday, and each provider over the last 24 hours; refreshes every 15 seconds. |
| Analytics | Volume, delivery/failure/fallback rates, time to deliver, top apps, failures by reason. |
| Costs | Cost over time by channel, by app and sender, per (delivered) message, month to date with projection, SMS credits left, credits used per day and days left, monthly CSV per app. |
| Cost rates | The rate table, display currency and exchange rates; recalculate estimates. |
| Apps & keys | Apps, their senders, status webhooks, scoped API keys, and which channels recipients may opt out of. |
| Opt-outs | Who must not be contacted, by app (or all apps) and channel (or all channels), shown by contact name where the number or address is a contact's; filter by app, channel and recipient or name. |
| Agents & audit | Admin tokens for AI agents and scripts, and the audit log of every admin change. |
| WhatsApp | Provider connection status, and per instance: state, close reason, since when, last check; a banner while one is down. |
| Contacts | Address book: name, phone, email, organisation, notes; per contact its WhatsApp status and *WhatsApp confirmed* tick, opt-outs and latest messages. |

**Delivery rate** is delivered (or read) deliveries over the deliveries a provider has answered for: `sent`,
`delivered`, `read` or `failed`. Pending, skipped and cancelled deliveries are left out. `sent` means accepted by the
provider with no receipt yet (an email before its delivery event, or without delivery events at all): it is in the
base but counts as neither delivered nor failed, and is shown as "awaiting receipt". A message's overall status is
recomputed from its deliveries every time one of them changes.

## Cost tracking

Every delivery records what it cost when it is sent, and again when the provider reports billing:
`cost_amount`, `cost_currency`, `units` and `cost_source` — `provider` when the provider reported it, `estimated`
when it comes from the rate table.

| Channel | Units | How the cost is worked out |
| --- | --- | --- |
| SMS (MsgOwl) | segments: GSM-7 160/153 characters, UCS-2 (Thaana, emoji) 70/67 | segments × `COST_SMS_PER_SEGMENT`. MsgOwl's message record documents no cost or part count; if it ever returns one (`cost`, `price`, `credits`, `parts`, `segments`, ...), RelayBoss uses it (`provider`). |
| WhatsApp (Evolution) | messages | `COST_WHATSAPP_EVOLUTION_PER_MESSAGE` (0: no per-message charge). |
| WhatsApp (Meta) | billed messages | The `pricing` object of Meta's status webhooks: `billable: false` or a free type (service window, free entry point) and failed messages cost 0 (`provider`); billable messages cost the rate of their category (marketing, utility, authentication, service). |
| Email (Cloudflare) | emails | 0 for the first `COST_EMAIL_FREE_PER_MONTH` emails of each calendar month (UTC), then `COST_EMAIL_PER_1000` / 1,000 each. |

Each rate has its own currency; analytics add costs up in `COST_DISPLAY_CURRENCY` with `COST_FX_RATES` (default
MVR, USD→MVR 15.42). Changing rates (env or the *Cost rates* page) applies to new deliveries only; **Recalculate
estimates** re-prices estimated costs with the current rates (whole calendar months) and gives older deliveries a
cost, keeping provider-reported ones. The *Costs* page also shows the last MsgOwl balance (read hourly) and how
many days it lasts at the last 7 days' pace.

### SMS credits

MsgOwl's `GET /balance` returns a bare number (`{"balance": "188799"}`) with no unit. On current MsgOwl accounts it
is **SMS credits left**, so RelayBoss treats it as credits by default (`MSGOWL_BALANCE_UNIT=credits`):

- *SMS credits left* is the balance as a count, not money.
- *SMS credits used per day* (last 7 days, all apps) sums the segments recorded on each sent SMS; one credit per
  segment.
- *Account burn (all systems)*: the MsgOwl account can be shared with other systems, so RelayBoss's own sends
  understate how fast the balance goes. The hourly check stores every balance it reads (kept 90 days); the burn is
  the 7-day linear trend of the balance's drops, with top-ups (increases) left out. It needs at least 6 hours of
  samples.
- *Days left* = credits left ÷ account burn a day. Until there is enough balance history it falls back to credits
  left ÷ RelayBoss's average credits a day over the last 7 days.
- *RelayBoss share* = RelayBoss's credits a day ÷ account burn.
- The money value is shown only as credits × `COST_SMS_PER_SEGMENT`, labelled *estimated*.
- `SMS_BALANCE_ALERT_BELOW` is in credits (e.g. `20000`); `SMS_BALANCE_ALERT_DAYS` (default `14`) alerts when days
  left at the account burn drops below it.

Set `MSGOWL_BALANCE_UNIT=currency` for an account whose balance is money in `COST_SMS_CURRENCY`: the burn is then
money a day, and RelayBoss's share comes from the last 7 days' SMS cost.

What MsgOwl documents (checked 2026-12): the [API docs](https://msgowl.com/docs) give no unit for the balance and say
nothing about credits, segments or Unicode; the [pricing page](https://msgowl.com/pricing) prices "per SMS"
(MVR 0.20). RelayBoss assumes the usual SMS-gateway rule: **one credit = one segment (part)**, and Thaana/emoji texts
are sent as UCS-2, so they fill a segment at 70 characters (67 per part when split) instead of 160/153. A Thaana
message therefore uses more credits for the same length — through more segments, not a higher per-segment charge.
This is not confirmed by MsgOwl; compare *credits used per day* with the drop in the balance and tell us if they
differ.

Admin API: `GET /admin/api/analytics/cost`, `GET /admin/api/analytics/cost/export.csv?month=YYYY-MM` (cost per app
for billing), `GET|PUT|DELETE /admin/api/settings/cost-rates`, `POST /admin/api/costs/recalculate`; the message
detail has `cost` per delivery and MCP `analytics_summary` includes `cost`.

## AI agents: admin tokens and MCP

A signed-in admin can create **admin tokens** (`rba_…`, page *Agents & audit*) for AI agents and scripts. Tokens
are stored hashed, expire (at most `ADMIN_TOKEN_MAX_DAYS`) and can be revoked.

| Scope | Allows |
| --- | --- |
| `admin:read` | message log and delivery status, analytics and costs, apps and senders, opt-outs, contacts, audit log, WhatsApp connection status |
| `admin:write` | edit senders, add/remove opt-outs, add/edit/delete contacts, send test messages, change cost rates and recalculate estimates |

Tokens can never create API keys, apps or other admin tokens. Every token request goes to the audit log.

`POST /mcp` is a stateless [Model Context Protocol](https://modelcontextprotocol.io) endpoint (Streamable HTTP)
authenticated with an admin token. Tools: `search_messages`, `get_message`, `analytics_summary`,
`list_apps`, `whatsapp_status`, `list_contacts`, `get_contact`, `create_contact`, `update_contact`,
`delete_contact`, `set_whatsapp_confirmed`, `list_opt_outs`, `add_opt_out`,
`remove_opt_out` (both take an optional `app` and `channel`), `send_test_message` — a token only sees the
tools its scopes allow.

```json
{ "mcpServers": { "relayboss": { "type": "http", "url": "https://relayboss.example.com/mcp",
  "headers": { "Authorization": "Bearer rba_..." } } } }
```

## Dhivehi and right-to-left

RelayBoss was built for a Dhivehi-speaking audience, so Thaana is a first-class language, not an afterthought:

- Dhivehi content is detected (mostly Thaana letters) and emails in the built-in layout are rendered right-to-left
  with Thaana fonts about 1.2× the English size;
- SMS length accounting knows Thaana is UCS-2 (70 characters per SMS);
- the admin message view renders Dhivehi right-to-left.

Phone numbers default to the Maldives (`DEFAULT_COUNTRY_CODE=960`, 7-digit local numbers); change both for
other countries.

## Security model

| Credential | Prefix | Used for | Limits |
| --- | --- | --- | --- |
| App API key | `rb_<app>_…` | `/v1/*` | Scopes `messages:send`, `messages:read`, `attachments:write`, `opt-outs:read`, `opt-outs:write`, `inbox:proxy` (people's push devices and inboxes; front app only, never by default); optional channel list; per-app senders. Missing scope → `403 insufficient_scope`, channel → `403 channel_not_allowed`. |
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
packages/shared     Routing, message content, SMS length, phone numbers
packages/email      React Email layout for text/Markdown email (apps can use it to build their own HTML)
packages/client     Typed API client and webhook verification
```

`pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`. After changing `apps/api/src/db/schema.ts`, run
`pnpm db:generate` and commit the new migration.

## Roadmap

Planned work — email bounce events, scheduled and bulk sends, quiet hours, metrics, a Helm
chart and more — is tracked in [ROADMAP.md](ROADMAP.md).

## Contributing

Issues and pull requests are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md) and the
[Code of Conduct](CODE_OF_CONDUCT.md) first.

## License

[Apache-2.0](LICENSE)
