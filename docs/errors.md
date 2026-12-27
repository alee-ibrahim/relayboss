# Errors and statuses

RelayBoss hides the differences between providers: every error the API returns has the same shape, and every
provider failure is mapped to one stable delivery error code. This page is the catalogue; each problem `type`
URL links to its section here.

- [Error responses](#error-responses)
- [Request errors](#request-errors) (HTTP API)
- [Message and channel statuses](#message-and-channel-statuses)
- [Routing plan reasons](#routing-plan-reasons)
- [Delivery errors](#delivery-errors) (provider failures, normalized)
- [How provider responses are mapped](#how-provider-responses-are-mapped)
- [WhatsApp connection alerts](#whatsapp-connection-alerts)
- [Status webhooks](#status-webhooks)

## Error responses

Every error is `application/problem+json` ([RFC 9457](https://www.rfc-editor.org/rfc/rfc9457)):

```json
{
  "type": "https://alee-ibrahim.github.io/relayboss/errors.html#validation_failed",
  "title": "Request validation failed",
  "status": 400,
  "code": "validation_failed",
  "detail": "2 fields are invalid: body.to, body.content.text.",
  "hint": "Fix the fields listed in `errors` and send the request again.",
  "request_id": "req_6c0c5b7e-5d4f-4a51-9a39-2f1f4a3b9c10",
  "errors": [
    { "field": "body.to", "code": "custom", "message": "Give to.phone, to.email or to.user." },
    { "field": "body.content.text", "code": "required", "message": "Required." }
  ]
}
```

| Member | Meaning |
| --- | --- |
| `code` | Stable, machine-readable. Branch on this, never on `detail`. |
| `title` | Fixed summary of the code. |
| `detail` | What was wrong with this request. |
| `hint` | What to do about it. |
| `request_id` | Same as the `X-Request-Id` response header. Send your own `X-Request-Id` (letters, digits, `._:-`, up to 128) to trace a call end to end. |
| `errors` | Validation only: one entry per field, `field` is a dotted path prefixed with `body`, `query`, `param` or `header`. Field `code`s: `required`, `invalid_type`, `too_small`, `too_big`, `invalid_format`, `invalid_value`, `unknown_field`, `custom`, `invalid_phone`. |

Some codes add members (for example `missing`, `retry_after`, `message_id`, `required_scope`); they are listed below.

Headers on every response: `X-Request-Id`. On authenticated `/v1` responses: `RateLimit-Limit`, `RateLimit-Remaining`,
`RateLimit-Reset` (seconds) and `RateLimit-Policy` (`<limit>;w=<window seconds>`). `429` and `503` add `Retry-After`.

## Request errors

### validation_failed

`400` — the body, query, path or headers do not match the schema. `errors` lists every field with a short message.
Fix those fields and retry.

### malformed_json

`400` — the body is not valid JSON.

### invalid_request

`400` — the request is not valid in a way not covered by a more specific code. Check it against `/docs`.

### invalid_cursor

`400` — admin message log or `GET /v1/inbox`: `cursor` is not a value returned by the previous page.

### invalid_range

`400` — admin analytics: `from`/`to` are not ISO 8601 timestamps, or `from` is not before `to`.

### invalid_tz

`400` — admin analytics: `tz` is not an IANA time zone name.

### empty_file

`400` — the uploaded attachment has no content.

### unauthorized

`401` — no API key, an unknown or revoked key, or the key's app is disabled. Send `Authorization: Bearer rb_<app>_...`.
The admin API and `/mcp` use the same code for missing or expired admin tokens.

### insufficient_scope

`403` — the key lacks a scope. `required_scope` names it (`messages:send`, `messages:read`, `attachments:write`,
`admin:read`, `admin:write`).

### forbidden

`403` — admin API: the signed-in user is not an administrator, or the action needs a signed-in administrator instead of a token.

### channel_not_allowed

`403` — the key is limited to some channels and the request forces another one. `channels` lists the refused ones.
With `"channels": "auto"` the limits are applied silently and show up in the plan as `channel_not_allowed`.

### sender_not_allowed

`403` — `from` names a sender that is not one of the app's senders.

### not_found

`404` — no such message or notification for your app (those of other apps are never visible), no such inbox item
for this person (`POST /v1/inbox/{id}/read`), or no such route.

### idempotency_conflict

`409` — the `Idempotency-Key` was already used by your app for a different request body. `message_id` is the
message created with it. Send the original body to get that message back, or use a new key.

The same key with the same body (whatever the key order in the JSON) is a replay: `202` with the original message,
in its current state, and `Idempotent-Replayed: true`.

### exists

`409` — admin API: an app or sender with that id already exists.

### contact_exists

`409` — admin API: another contact already has that phone number or email address (`contact_id` names it). Edit
that contact instead.

### has_messages

`409` — admin API: only apps that never sent a message can be deleted. Disable the app instead.

### revoked

`409` — admin API: a revoked API key cannot be changed.

### opt_out_locked

`409` — `POST /v1/opt-outs`: the app does not let recipients opt out of that channel (an admin set it under the
app's opt-out settings, e.g. for one-time codes or security alerts). `locked_channels` lists them.

### push_not_configured

`409` — `GET /v1/push/public-key`, `POST /v1/devices`: this RelayBoss has no push provider. The operator sets
`PUSH_PROVIDER=webpush` and `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`.

### gone

`410` — admin API: the attachment is past its retention and was deleted.

### payload_too_large

`413` — JSON bodies are capped at 1 MiB, attachments at `ATTACHMENT_MAX_BYTES`. `max_bytes` gives the limit.

### unsupported_media_type

`415` — `POST /v1/messages` needs `Content-Type: application/json`; `POST /v1/attachments` takes
`multipart/form-data` (field `file`) or JSON `{"url": ...}`. `accepted` lists the types.

### invalid_phone

`422` — `to.phone` cannot be read as a phone number. Use international format (`+1 202 555 0101`) or a local number
of `LOCAL_NUMBER_LENGTH` digits.

### no_recipient

`422` — none of `to.phone`, `to.email` and `to.user` was given. (`POST /v1/notifications` never answers this: an
approval to a contact without a phone is accepted with the WhatsApp channel `skipped`, reason `no_address`.)

### unknown_user

`422` — `POST /v1/messages`: `to.user` is an Entra object id that no contact has and that has no registered push
device (a person with push devices but no contact yet gets push only). Add the id to the person's contact (admin API
`PATCH /admin/api/contacts/{id}` with `entra_oid`, or the MCP tool `update_contact`), or send to `to.phone` /
`to.email` instead. `POST /v1/notifications` accepts such a person: the inbox item is created and every channel is
`skipped` (push `no_push_device`; WhatsApp of an approval `no_contact`).

### sms_too_long

`422` — the SMS text (`content.sms`, else `content.text`) needs more parts than `SMS_MAX_SEGMENTS`. `sms` has `encoding` (`gsm7` or `ucs2`), `units`, `segments`,
`remaining` and `max_segments`. Thaana is UCS-2: 70 characters (67 per part when split).

### invalid_content

`422` — the message would go out by email (an email address was given with `"channels": "auto"`, or `email` was
listed in `channels`) but `content.subject` is missing. Add a subject, or leave `to.email` out.

### link_not_allowed

`422` — `POST /v1/notifications`: `link` is not on the sending app's link origin (scheme, host and port, e.g.
`https://helpdesk.example.com`), or the app has none. `link_origin` is the app's origin (or null). An admin sets it
on the app (admin app detail, or `PATCH /admin/api/apps/{id}` with `linkOrigin`); leave `link` out otherwise.

### unknown_attachment

`422` — an attachment id is unknown, belongs to another app, or expired. `missing` lists them.

### unknown_app

`422` — admin API: create the app first.

### app_disabled

`422` — MCP test send: the app is disabled.

### invalid_sender

`422` — admin API: the sender value has the wrong format for its channel.

### unknown_sender

`422` — admin API: the sender is not one of the app's senders.

### not_editable

`422` — admin API: SMS senders have no settings to edit; remove the sender and add another.

### no_webhook

`422` — admin API: the app has no status webhook URL to test.

### domain_not_allowed

`422` — admin API: email senders must use a domain in `EMAIL_ALLOWED_DOMAINS`.

### invalid_value

`422` — admin API: a value is not allowed (see `detail`).

### too_long

`422` — admin API: an admin token may not last longer than `ADMIN_TOKEN_MAX_DAYS`.

### rate_limited

`429` — the app's `rate_limit_per_minute` is used up. Wait `Retry-After` seconds (also in `retry_after`).

### internal_error

`500` — a bug or an unexpected failure. Retry later; report the `request_id` if it persists.

### fetch_failed

`502` (or `400` when the URL is refused) — RelayBoss could not fetch an attachment URL: the host is not in
`ATTACHMENT_URL_ALLOWED_HOSTS`, the server answered an error, or the URL is not http(s).

### service_unavailable

`503` — the database is unreachable. Retry after `Retry-After` seconds.

### oidc_unavailable

`503` — admin sign-in: the OIDC issuer did not answer.

## Message and channel statuses

The same statuses are used for every provider, for each channel and for the message as a whole:

| Status | Meaning |
| --- | --- |
| `queued` | Accepted, waiting for a worker. |
| `sending` | A send attempt is in progress or will be retried (the provider was unreachable or rate limiting). |
| `sent` | The provider accepted it. |
| `delivered` | The recipient's device or mailbox got it. |
| `read` | Read (WhatsApp only). |
| `failed` | Gave up; `error` says why. |
| `fallback_scheduled` | The SMS held back in case WhatsApp is not delivered. `scheduled_at` is when it goes out (set once WhatsApp is sent). |
| `skipped` | Not attempted; `skip_reason` says why. |
| `cancelled` | Cancelled before sending. |

The message `status` is the furthest any live channel got (`read` > `delivered` > `sent` > `sending` > `queued`).
It is `failed` only when every live channel failed, and `skipped` when nothing could be sent. A WhatsApp delivery
replaced by an SMS fallback keeps its own status and `replaced_by`, but no longer counts toward the message status.

The admin message log rolls a message up as `queued`, `sending` (something still waiting to be handed over), `sent`
(everything handed to its provider, nothing failed, not all confirmed delivered), `delivered`, `partial` (some
failed) or `failed`. Email through Cloudflare has no delivery receipt, so an email-only message ends at `sent`; a
later delivered or bounce event moves it on.

Each channel has `timestamps` (`queued_at`, `sent_at`, `delivered_at`, `read_at`, `failed_at`, `skipped_at`) and a
`timeline` of every transition. `provider_response` holds the provider's raw answer and status codes, apart from the
normalized fields, for debugging.

## Routing plan reasons

`plan` has one entry per channel considered (WhatsApp, SMS and email with `"channels": "auto"`, plus push when the
message is for a person, `to.user`): `decision` is `send`, `fallback` or `skip`, with a `reason_code` and a plain `reason`.

| `reason_code` | Decision | Meaning |
| --- | --- | --- |
| `on_whatsapp` | send | The cached lookup says the number is on WhatsApp; `checked_at` says when. |
| `whatsapp_unchecked` | send | Not checked yet: checked just before sending; SMS is used if it is not on WhatsApp. |
| `sms_fallback` | fallback | SMS goes out if WhatsApp fails or is not delivered within `fallback_after_minutes` of being sent. |
| `whatsapp_failed` | fallback | The SMS fallback went out because WhatsApp failed; `whatsapp_error` is the provider's actual error (e.g. `whatsapp_template_required`) and the reason quotes it. Replaces `sms_fallback` once WhatsApp has failed. |
| `sms_instead_of_whatsapp` | send | WhatsApp cannot be used (see the reason); SMS straight away. |
| `email_given` | send | An email address was given and the content has a subject. |
| `push_devices` | send | Push: the person (`to.user`) has registered push devices; `devices` says how many. Every one gets it. |
| `requested` | send | Forced in `channels`. |
| `no_address` | skip | No phone number / email address for this channel. |
| `no_content` | skip | The content cannot go out on this channel (email without `content.subject`). |
| `opted_out` | skip | The recipient opted out of this channel, for this app or for every app (see [Opt-outs](../README.md#opt-outs)). Auto mode then uses the next allowed channel (WhatsApp opted out → SMS). A delivery already queued when an opt-out is added is skipped with this reason just before sending. |
| `not_on_whatsapp` | skip | The number is known not to be on WhatsApp. |
| `channel_not_allowed` | skip | The API key may not send on this channel. |
| `provider_not_configured` | skip | No provider is configured for this channel. |
| `no_push_device` | skip | Push: the person has no registered push device (also when every device turned out to be gone at send time). |
| `expired` | skip | Push: the notification's `ttl` ran out before a push service took it (an outage, a queue behind). |
| `no_contact` | skip | The person (`to.user`) has no contact, so no phone number or email address. Shown instead of `no_address`; an approval to an unknown person reports its WhatsApp channel skipped with it. |
| `whatsapp_disconnected` | skip | Auto mode: the sending WhatsApp instance (Evolution) is disconnected; `disconnected_since` says since when. SMS goes out instead. A WhatsApp delivery already queued when the instance went down is also skipped with this reason and handed to SMS. |

A channel can also show `skip_reason.code = "whatsapp_delivered"`: the SMS fallback was not needed.

RelayBoss does not guess whether a provider will accept a message: WhatsApp through Meta is sent like any other
WhatsApp (the app's `whatsapp.meta.template` when given, else the text), and if Meta refuses it the SMS fallback
says why (`whatsapp_failed`). Messages from older versions may still show `meta_template_required` (WhatsApp
through Meta skipped up front); it is no longer produced.

## Delivery errors

When a channel fails, `channels[].error` is:

```json
{
  "code": "recipient_invalid",
  "reason": "The operator reported the number as invalid.",
  "retryable": false,
  "provider_code": "delivery_status=6 sms_status=6",
  "provider_message": null
}
```

`retryable` errors are retried by RelayBoss with backoff (about 15 s doubling to 15 min, 5 attempts; a provider
`Retry-After` is honoured exactly). Everything else fails at once, and in auto mode a failed WhatsApp delivery
hands over to SMS straight away. Codes marked *alert* also notify operators (log, error tracking and
`ALERT_WEBHOOK_URL`, at most hourly per provider and code).

### recipient_invalid

The number or address is not valid (operator says invalid, sender equals recipient, Cloudflare plan only allows
verified destinations). Not retryable. Check the recipient.

### recipient_not_on_whatsapp

The number is not on WhatsApp. RelayBoss remembers this (`WHATSAPP_LOOKUP_TTL_DAYS`) and sends SMS instead.

### recipient_opted_out

The recipient opted out of marketing messages or blocked the business (WhatsApp).

### recipient_unreachable

The provider would not deliver to this recipient now: WhatsApp's per-user engagement limit (131049) or a test
number not on the allowed list (131030). Retrying soon does not help.

### recipient_suppressed

The email address (or sender) is on Cloudflare's suppression list.

### recipient_bounced

The email bounced permanently.

### whatsapp_template_required

WhatsApp (Meta) refused free-form text: the recipient has not replied in the last 24 hours, so only an approved
template may be sent (Meta 131047, also 470). Not retryable; in auto mode the SMS fallback goes out at once. To
reach WhatsApp outside the window, send the app's approved template in `whatsapp.meta.template`.

### whatsapp_template_invalid

WhatsApp (Meta) rejected the template the app sent in `whatsapp.meta.template`: it does not exist, is not approved,
is paused or disabled, has no translation for the language, or the parameters do not match (Meta 132xxx). Not
retryable; in auto mode the SMS fallback goes out at once. `provider_message` holds Meta's details. Fix the template
or its parameters in the app.

### outside_service_window

*Legacy.* Recorded before `whatsapp_template_required` replaced it; no longer produced.

### provider_auth_failed

*Alert.* The provider rejected RelayBoss's credentials or they lack a permission/scope (MsgOwl `message.write`,
Meta token, Cloudflare Email Sending permission, Evolution API key). An operator must fix the configuration.

### provider_balance_low

*Alert.* The provider account has no balance (MsgOwl) or a payment problem (Meta). Set `SMS_BALANCE_ALERT_BELOW`
(in SMS credits by default, see `MSGOWL_BALANCE_UNIT`) to be warned before it runs out; `SMS_BALANCE_ALERT_DAYS`
(default 14) also warns when the balance lasts fewer days than that at the account's burn rate (all systems).

### provider_rate_limited

Retryable. The provider is throttling; RelayBoss waits for its `Retry-After`.

### provider_account_restricted

*Alert.* The provider account is restricted, suspended or flagged (Meta policy enforcement, Cloudflare sending paused).

### provider_not_configured

*Alert.* The channel is not set up: no provider configured in RelayBoss, WhatsApp number not registered, Evolution
instance missing, Cloudflare setup still in progress (retried).

### sender_not_approved

*Alert.* The sender ID, number or domain is not approved (MsgOwl sender ID pending, Cloudflare sender domain not
configured, WhatsApp display name not approved).

### template_not_approved

*Legacy.* Recorded before `whatsapp_template_invalid` replaced it; no longer produced.

### template_params_invalid

*Legacy.* Recorded before `whatsapp_template_invalid` replaced it; no longer produced.

### content_rejected

The provider refused the content (MsgOwl scam filter, invalid email content, unsupported WhatsApp message type).

### attachment_too_large

The attachments exceed the provider's limit (Cloudflare 25 MiB in total).

### attachment_rejected

The provider refused an attachment, usually its type.

### provider_bad_request

The provider called the request malformed. This is most likely a RelayBoss bug; please report it.

### provider_unavailable

Retryable. The provider timed out, was unreachable or answered 5xx (or WhatsApp's Evolution instance is disconnected).

### delivery_failed

The provider or the operator reported the message as failed without saying more.

### template_missing

The message has no content to send: it was redacted before it went out, or it was accepted before RelayBoss became content-only.

### unknown_provider_error

The provider returned an error RelayBoss does not recognise. `provider_code` and `provider_message` hold what it
said; please report it so it can be mapped.

## How provider responses are mapped

### Web Push (push)

One push delivery goes to every device of the person. It is `sent` when any device's push service accepted it
(`201`), and is then not retried, so no device gets it twice; `provider_response.devices` lists each device's
result. `404`/`410` from a push service means the subscription is gone: the device is removed (if that leaves none,
the delivery is `skipped` with `no_push_device`). When every device failed: `429` → `provider_rate_limited`,
`408`/`5xx`/network errors → `provider_unavailable` (retried), `401`/`403` (VAPID key rejected) →
`provider_auth_failed`, `413` or a payload over 3800 bytes → `content_rejected`, `400` → `provider_bad_request`.

### MsgOwl (SMS)

MsgOwl's API is thin, so most of the mapping is defensive:

- Error bodies are only `{"message": "..."}`. HTTP `422` ("resource couldn't be created") covers every refusal —
  no balance, unknown sender ID, bad recipient, too many recipients — so the message text is matched:
  balance/credit → `provider_balance_low`, sender/header → `sender_not_approved`, recipient/number →
  `recipient_invalid`, body/content → `content_rejected`, anything else → `provider_bad_request`.
- `401` (`"Request not allowed (incorrect access_key)"`) and missing scopes → `provider_auth_failed`.
- `429` carries both `Retry-After` and `retry_after`; POST is limited to 50 requests a minute per account, so
  RelayBoss throttles itself to `MSGOWL_SENDS_PER_MINUTE`. `408`/`5xx` → `provider_unavailable`.
- A `2xx` without a message `id` is treated as an error (its `message` is classified as above).
- There is no delivery webhook: RelayBoss polls `GET /messages/{id}` every minute. The per-recipient
  `delivery_status` (MsgOwl: 1 delivered, 3 scheduled, 5 retry, 6 failed, 7 delivered duplicate, 8 scam) and
  `sms_status` (operator: 1 delivered, 5 failed, 6 invalid) map to: delivered for 1/7 or operator 1; failed for
  6/8 or operator 5/6 (`recipient_invalid` for operator 6, `content_rejected` for scam, else `delivery_failed`);
  still `sent` otherwise. The message-level `status` field is undocumented and ignored.
- The documented bulk limit (10,000 recipients) disagrees with the example error (25,000); RelayBoss sends one
  recipient per message, so it never hits it.

### Meta WhatsApp Cloud API

[Error codes](https://developers.facebook.com/docs/whatsapp/cloud-api/support/error-codes) are mapped by `code`
(send errors and failed-status webhooks alike):

| Codes | Delivery error |
| --- | --- |
| 0, 3, 10, 190, 200–299, 131005 | `provider_auth_failed` |
| 4, 80007, 130429, 131056 | `provider_rate_limited` |
| 368, 130497, 131031, 131048, 131064 | `provider_account_restricted` |
| 131026 | `recipient_not_on_whatsapp` |
| 131049, 131030 | `recipient_unreachable` |
| 131047, 470 | `whatsapp_template_required` |
| 131050, 130403 | `recipient_opted_out` |
| 131021 | `recipient_invalid` |
| 1, 2, 131000, 131016, 133004, 131057, 2494100 | `provider_unavailable` |
| 33, 131045, 133006, 133010 | `provider_not_configured` |
| 131037 | `sender_not_approved` |
| 131042 | `provider_balance_low` |
| 132000–132999 | `whatsapp_template_invalid` |
| 131051 | `content_rejected` |
| 131053 | `attachment_rejected` |
| 100, 131008, 131009, 135000 | `provider_bad_request` |

Unknown codes fall back to the HTTP status. `error_data.details` is kept as `provider_message`.

### Evolution API (WhatsApp)

Errors look like `{"status": 400, "error": "Bad Request", "response": {"message": ...}}`. A `message` list with
`{"exists": false}` → `recipient_not_on_whatsapp`; `401`/`403` → `provider_auth_failed`; "instance does not exist"
→ `provider_not_configured`; "Connection Closed" / not connected / `5xx` → `provider_unavailable`. An `ERROR`
status on the `MESSAGES_UPDATE` webhook → `delivery_failed`.

`CONNECTION_UPDATE` webhooks (and a check every 5 minutes) record each instance's state: `open`, `connecting` or
`close` (`refused` counts as `close`). The Baileys `statusReason` becomes the close reason: 401 `logged_out`,
403 `forbidden`, 408 `connection_lost`, 411 `multidevice_mismatch`, 428 `connection_closed`,
440 `connection_replaced`, 500 `bad_session`, 503 `service_unavailable`, 515 `restart_required`, otherwise
`status_<code>`; a refused QR pairing is `qr_refused`. See [WhatsApp connection alerts](#whatsapp-connection-alerts).

### Cloudflare Email Service

[Send API errors](https://developers.cloudflare.com/email-service/api/send-emails/rest-api/) are mapped by code:
10001/10201/10000/10003 → `provider_bad_request`; 10200 → `attachment_too_large`; 10202 → `content_rejected`;
10205 → `recipient_suppressed`; 10101/10102/10103 → `provider_auth_failed`; 10105/10203/10207 →
`provider_account_restricted`; 10204 → `sender_not_approved`; 10208 → `recipient_invalid`; 10206 →
`provider_not_configured` (retried); 10004 → `provider_rate_limited`; 10002/10100 → `provider_unavailable`.
On success, a recipient in `permanent_bounces` → `recipient_bounced`, in `suppressed_recipients` →
`recipient_suppressed`, in `delivered` → delivered.

## WhatsApp connection alerts

When an Evolution instance goes from connected to `close` (logged out, connection lost, ...), RelayBoss starts an
incident: it alerts operators once (log, error tracking and `ALERT_WEBHOOK_URL`) and auto routing treats WhatsApp as
unavailable (`whatsapp_disconnected`) until the instance is `open` again. `connecting` keeps the incident open. When
it reconnects, one `whatsapp.reconnected` notice follows.

```json
{
  "type": "whatsapp.disconnected",
  "provider": "evolution",
  "instance": "main",
  "state": "close",
  "reason": "logged_out",
  "status_reason": 401,
  "down_since": "2026-12-08T09:15:00.000Z",
  "down_for_seconds": null,
  "at": "2026-12-08T09:15:00.000Z"
}
```

`whatsapp.reconnected` has the same shape with `state: "open"`, `reason: null` and `down_for_seconds` set. Current
state: admin UI *WhatsApp* page, `GET /admin/api/whatsapp/status` (`instances`) and the MCP tool `whatsapp_status`.

## Status webhooks

Give an app a status webhook URL and RelayBoss POSTs an event for every channel transition:

| Type | When |
| --- | --- |
| `message.sent` | A channel was accepted by its provider. |
| `message.delivered` | A channel was delivered. |
| `message.read` | A WhatsApp message was read. |
| `message.failed` | A channel failed (`data.channel.error` says why). Check `data.message.status`: a fallback may still deliver. |
| `message.fallback` | WhatsApp was handed over to SMS (`data.channel` is the new SMS). |
| `inbox.created` | Front app only: a notification put an item in a person's inbox. |
| `inbox.read` | Front app only: an inbox item was marked read (one event per item, also for read-all and a sending app's group read). |

The `inbox.*` events go to every enabled app that has an active key with `inbox:proxy` (the front app) and a status
webhook URL, with `data: { "user", "item": <inbox item>, "unread_count" }` instead of a message; see
[push-api.md](push-api.md#4-inbox).

Every event has the same shape; `data.message` is exactly what `GET /v1/messages/{id}` returns at that moment:

```json
{
  "id": "evt_2c1d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f",
  "object": "event",
  "type": "message.delivered",
  "created_at": "2026-12-07T09:30:41.000Z",
  "data": { "channel": { "id": "…", "channel": "whatsapp", "status": "delivered", "…": "…" }, "message": { "id": "…", "status": "delivered", "…": "…" } }
}
```

Headers: `RelayBoss-Event-Id`, `RelayBoss-Event-Type`, `RelayBoss-Timestamp` and
`RelayBoss-Signature: t=<unix>,v1=<hex>`, where `v1` is HMAC-SHA256 of `"<t>.<raw body>"` keyed with the app's
webhook secret. To verify:

1. Take `t` and `v1` from `RelayBoss-Signature`.
2. Compute HMAC-SHA256 of `t + "." + rawBody` (the bytes as received, before parsing) with the secret.
3. Compare with `v1` in constant time, and reject if `t` is more than 5 minutes from your clock.
4. Deduplicate on the event `id`; answer `2xx` quickly.

```ts
import { verifyWebhook } from "@relayboss/client";
const event = await verifyWebhook(process.env.RELAYBOSS_WEBHOOK_SECRET!, rawBody, req.headers["relayboss-signature"]);
```

5xx answers, 408, 429, network errors and timeouts (15 s) are retried with backoff (30 s doubling, up to 1 h,
8 retries) with the same event `id`; other 4xx answers are tried 3 times, then dropped. Every attempt is shown under
**Webhook deliveries** in the admin app detail, and operators get one alert when an app's webhook has been failing
for over an hour. Events can arrive out of order; use `data.message` (current state) rather than the event type alone.
