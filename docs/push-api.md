# Staff notifications: push devices, sends, inbox (API contract)

This is the contract between RelayBoss and the **front app**: the one web app people install and sign in to (for
example a launcher or portal app), which owns the service worker and shows the notification inbox. Other apps only send.

| # | What | Status |
| --- | --- | --- |
| 0 | `GET /v1/push/public-key`: VAPID public key | **Live** |
| 1 | `POST /v1/devices`: register or refresh a device | **Live** |
| 2 | `DELETE /v1/devices/{id}`, `POST /v1/devices/unregister`: remove a device; `GET /v1/devices?user=` | **Live** |
| 3 | `POST /v1/notifications`: send to a person (approval → WhatsApp + push + inbox, else push + inbox) | **Live** |
| 4 | `GET /v1/inbox?user=`: a person's inbox, paginated, with unread count | **Live** |
| 5 | `POST /v1/inbox/{id}/read`, `POST /v1/inbox/read-all`: mark read | **Live** |

Endpoints may still gain optional fields, never lose or rename the ones below.

## Conventions

- **Base URL:** your RelayBoss, e.g. `https://relay.internal.example.com`. Server to server only: browsers and
  phones never call RelayBoss. The front app's backend proxies for the signed-in person.
- **Auth:** `Authorization: Bearer rb_<app>_<secret>` (an app API key). Scopes:
  - `inbox:proxy`: devices (0, 1, 2) and the inbox (4, 5) for any person. Give it **only** to the front app's key.
    New keys never get it by default; an admin ticks it on the key.
  - `messages:send`: sending (3). Every app that sends needs it (the front app too, for its own notifications).
  - `messages:read`: reading back a sent notification by id (`GET /v1/notifications/{id}`).
- **People** are identified by their Microsoft Entra ID **object id** (`oid` claim), a GUID; any case accepted,
  always returned lower case.
- **JSON** in and out (`Content-Type: application/json`); times are ISO 8601 UTC.
- **Errors** are `application/problem+json` (RFC 9457), see [errors.md](errors.md):

  ```json
  {
    "type": "https://alee-ibrahim.github.io/relayboss/errors.html#insufficient_scope",
    "title": "Missing scope",
    "status": 403,
    "code": "insufficient_scope",
    "detail": "This key or token lacks the \"inbox:proxy\" scope.",
    "hint": "Use a key that has the scope named in `detail`, or ask an admin to add it.",
    "request_id": "req_01J...",
    "required_scope": "inbox:proxy"
  }
  ```

  Common to every endpoint: `401 unauthorized` (unknown/revoked key, disabled app), `403 insufficient_scope`,
  `400 validation_failed` (with `errors: [{ field, code, message }]`), `415 unsupported_media_type`,
  `429 rate_limited` (wait `Retry-After` seconds), `500 internal_error`, `503 service_unavailable`.
  Branch on `code`, never on `detail`.

## 0. VAPID public key

```http
GET /v1/push/public-key
Authorization: Bearer rb_launcher_...
```

`200`:

```json
{ "public_key": "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM" }
```

Pass it (base64url → `Uint8Array`) as `applicationServerKey` to `pushManager.subscribe({ userVisibleOnly: true,
applicationServerKey })`. Fetch it on every app start and compare with the key the current subscription was made
with (`subscription.options.applicationServerKey`): if they differ, `unsubscribe()`, subscribe again and register the
new subscription. Permission is already granted, so there is no prompt.

Errors: `409 push_not_configured` (the operator has not set `PUSH_PROVIDER=webpush`).

## 1. Register a device

```http
POST /v1/devices
Authorization: Bearer rb_launcher_...
Content-Type: application/json

{
  "user": "3f1c2b9e-0000-4000-8000-0000000000c1",
  "endpoint": "https://fcm.googleapis.com/fcm/send/cXk...",
  "keys": { "p256dh": "BOr...65-byte-key-base64url", "auth": "q1w...16-byte-secret" },
  "label": "Chrome on Android",
  "user_agent": "Mozilla/5.0 (Linux; Android 15) ..."
}
```

`endpoint` and `keys` are `PushSubscription.toJSON()` as the browser gives them; `user` is the signed-in person's
object id (from your session, never from the browser). `label` (≤ 100 characters) and `user_agent` (≤ 500) are
optional.

`201` (new) or `200` (the endpoint was already registered: refreshed, and moved to this `user` if it was someone
else's):

```json
{
  "id": "8d3e6f1a-2b4c-4d5e-9f60-718293a4b5c6",
  "user": "3f1c2b9e-0000-4000-8000-0000000000c1",
  "app": "launcher",
  "label": "Chrome on Android",
  "user_agent": "Mozilla/5.0 (Linux; Android 15) ...",
  "push_service": "fcm.googleapis.com",
  "created_at": "2026-12-14T08:00:00.000Z",
  "last_seen_at": "2026-12-14T08:00:00.000Z",
  "last_pushed_at": null
}
```

The endpoint itself is never returned (it is a capability URL). Keep `id` with the person's session if you want to
remove the device by id later.

Rules: register again on every app start (keeps `last_seen_at` fresh). A person keeps their 20 most recently seen
devices; older ones are dropped. RelayBoss deletes a device by itself when its push service says it is gone
(HTTP 404/410).

Errors: `400 validation_failed` (`user` not a GUID, fields missing), `409 push_not_configured`,
`422 invalid_value` with `errors[].code`:
- `invalid_endpoint`: not an https URL;
- `endpoint_not_allowed`: not on an allowed push service (`PUSH_ENDPOINT_ALLOWED_HOSTS`; default Google FCM,
  Apple, Mozilla and Microsoft);
- `invalid_key`: `keys.p256dh` is not a 65-byte or `keys.auth` not a 16-byte base64url value.

## 2. Remove a device, list devices

By id (sign-out, "remove this device" in settings):

```http
DELETE /v1/devices/8d3e6f1a-2b4c-4d5e-9f60-718293a4b5c6
Authorization: Bearer rb_launcher_...
```

By endpoint (after `subscription.unsubscribe()`, when you only know the endpoint):

```http
POST /v1/devices/unregister
Authorization: Bearer rb_launcher_...
Content-Type: application/json

{ "endpoint": "https://fcm.googleapis.com/fcm/send/cXk..." }
```

Both answer `200` with the removed device (same shape as above), or `404 not_found`. Treat `404` as done.

A person's devices, most recently seen first:

```http
GET /v1/devices?user=3f1c2b9e-0000-4000-8000-0000000000c1
Authorization: Bearer rb_launcher_...
```

`200`: `{ "items": [ <device>, ... ] }` (empty list when none).

## 3. Send to a person

Any app with `messages:send`:

```http
POST /v1/notifications
Authorization: Bearer rb_helpdesk_...
Idempotency-Key: helpdesk-notif-48211
Content-Type: application/json

{
  "to": { "user": "3f1c2b9e-0000-4000-8000-0000000000c1" },
  "approval": false,
  "kind": "ticket_updated",
  "title": "Ticket updated",
  "text": "Ticket 42 was updated: the printer on floor 2 is fixed.",
  "link": "https://helpdesk.example.com/tickets/42",
  "group": "ticket-42",
  "sensitive": false,
  "whatsapp": { "text": "Ticket 42 needs your approval: https://helpdesk.example.com/tickets/42" }
}
```

| Field | Required | Meaning |
| --- | --- | --- |
| `to.user` | yes | Entra object id of the person. |
| `approval` | no, default `false` | `true`: WhatsApp **and** push **and** inbox (someone is waiting for this person). `false`: push and inbox only, **never WhatsApp**. |
| `kind` | yes | The app's event name, ≤ 64 characters (`approval_needed`, `ticket_updated`...). Shown and filterable in the inbox. |
| `title` | yes | ≤ 200 characters. |
| `text` | yes | ≤ 1000 characters, plain text. |
| `link` | no | Where a tap goes; http(s), ≤ 2000 characters. Must be on the sending app's registered link origin (an admin sets it on the app). |
| `group` | no | ≤ 100 characters. Newer notifications with the same group replace older ones on the device (push `tag`). |
| `sensitive` | no, default `false` | `true`: the push shows only "New item in <app>"; the full title and text are only in the inbox. |
| `urgency` | no, default `normal` | Push only. `high` wakes a sleeping device and is delivered at once; keep it for what cannot wait. Approvals are always at least `high`. |
| `ttl` | no | Push only. Seconds the push service keeps it for a device it cannot reach, then drops it (0 to 2419200; default 24 hours). The inbox item stays. |
| `repeat` | no | Push only. `{ "every": 10, "times": 3 }`: push it again every 10 seconds (10 to 60), 3 more times (1 to 5), until it is marked read. See below. |
| `whatsapp.text` | no | WhatsApp text for approvals (default: `title` + `text` + `link`). Ignored when `approval` is `false`. |

Routing: the WhatsApp part of an approval goes to the person's contact phone exactly like `POST /v1/messages`
(opt-outs, SMS fallback when WhatsApp is not delivered). No email. The inbox item is always created, whoever the
person is:

| Person | `approval: false` | `approval: true` |
| --- | --- | --- |
| Contact with a phone, push devices | push | WhatsApp (SMS fallback) and push |
| Contact without a phone | push, or push `skipped` (`no_push_device`) | WhatsApp `skipped` (`no_address`), push as usual |
| No contact, push devices | push | WhatsApp `skipped` (`no_contact`), push |
| No contact, no push device | push `skipped` (`no_push_device`) | WhatsApp `skipped` (`no_contact`), push `skipped` (`no_push_device`) |

All of these answer `202`. When every channel is skipped, `status` is `skipped` and the inbox item is the only thing
the person gets; the front app still receives `inbox.created`. Add the person's id to their contact (with a phone)
to reach them by WhatsApp.

`202`:

```json
{
  "id": "6f1c2b9e-3a7d-4c1e-9b0a-5d2e8f4a1c3b",
  "object": "notification",
  "app": "helpdesk",
  "user": "3f1c2b9e-0000-4000-8000-0000000000c1",
  "approval": false,
  "status": "queued",
  "inbox_item": "c0a8012e-7f3b-4b6e-9d21-2f6a3e9b7c10",
  "read_at": null,
  "channels": [
    { "channel": "push", "status": "queued", "devices": 2 }
  ],
  "created_at": "2026-12-14T09:30:00.000Z",
  "links": { "self": "https://relay.example.com/v1/notifications/6f1c2b9e-3a7d-4c1e-9b0a-5d2e8f4a1c3b" }
}
```

For `approval: true`, `channels` also has `{ "channel": "whatsapp", "status": "queued" }` (and an `sms` entry once
the SMS fallback takes over). `status` and `channels[].status` use the message statuses of
[errors.md](errors.md#message-and-channel-statuses); with nothing to send on they are `skipped`, and the inbox item is
still there. A skipped channel carries its skip reason code in `reason`, e.g.
`{ "channel": "whatsapp", "status": "skipped", "reason": "no_contact" }` or
`{ "channel": "push", "status": "skipped", "devices": 0, "reason": "no_push_device" }`. `read_at` is when the inbox item was marked read (null until then). A
repeat with the same `Idempotency-Key` and body answers `202` with the original and `Idempotent-Replayed: true`.

Errors: `409 idempotency_conflict` (same key, different body), `422 link_not_allowed` (link not on the app's link
origin). An unknown person (no contact, no device) or an approval to a contact without a phone is not an error here:
see the table above. (`POST /v1/messages`, which has no inbox, still answers `422 unknown_user` for an unknown
person.)

The sending app can mark the item read when the person acts in the app itself (approves, opens the record):
`POST /v1/notifications/{id}/read` (no body, `messages:send`) → `200` with the notification; `404 not_found` when it
is not this app's. `GET /v1/notifications/{id}` (`messages:read`) reads it back with its current status. Status
webhooks to the sending app are the existing `message.sent/delivered/read/failed` events.

### Something that is happening now

For what someone must notice at once and is worthless a minute later, such as an incoming request that times out:

```json
{
  "to": { "user": "3f1c2b9e-0000-4000-8000-0000000000c1" },
  "kind": "request_waiting",
  "title": "Someone is waiting for an answer",
  "text": "The request ends in 30 seconds.",
  "link": "https://helpdesk.example.com/requests/42",
  "group": "request-42",
  "urgency": "high",
  "ttl": 30,
  "repeat": { "every": 10, "times": 3 }
}
```

- **It stops** as soon as the inbox item is read: when the person opens it, or when your app calls
  `POST /v1/notifications/read` with the group. Send a last notification with the same `group` to replace it on the
  device; mark the group read **first**.
- **One inbox item**, however often it is pushed. Every push has the same `tag`: the service worker shows it with
  `renotify: true` to sound again in the same place.
- **Few and far apart** on purpose: Android turns the sound down when an app notifies in quick succession, and Apple
  requires every push to be shown.
- **The rest is up to the device.** Android decides sound and pop-up by the site's notification settings and ignores
  `vibrate` and `requireInteraction`; Apple ignores `renotify` and `actions`.
- **No collapse key** is sent with `repeat` or a `ttl` of a minute or less: Google limits collapsible messages to 20 in
  a burst per device, then one every three minutes.
- A push already on its way when you mark it read can still arrive. Let the service worker ignore it once it has shown
  the last one.

### Mark a group read

A chat-style app sends one notification per message, all with the same `group` (e.g. `conversation-42`). When the
person reads the conversation in the app, it marks all of their unread items from this app with that group read in
one call (`messages:send`):

```http
POST /v1/notifications/read
Authorization: Bearer rb_helpdesk_...
Content-Type: application/json

{ "user": "3f1c2b9e-0000-4000-8000-0000000000c1", "group": "conversation-42" }
```

| Field | Required | Meaning |
| --- | --- | --- |
| `user` | yes | Entra object id of the person. |
| `group` | yes | The `group` the notifications were sent with, ≤ 100 characters (trimmed, matched exactly). |

`200`: `{ "marked": 3 }`. Only items sent by the calling app are touched; other apps' items with the same group stay
unread. The person's overall unread count is not returned (it covers other apps). Safe to repeat: a repeat answers
`{ "marked": 0 }` and keeps the first `read_at`. Like `read-all`, the front app gets one `inbox.read` webhook per
item marked.

Errors: `400 validation_failed` (`user` not a GUID, `user` or `group` missing or empty).

### What the service worker receives

Every push carries this JSON (encrypted to the device):

```json
{
  "id": "6f1c2b9e-3a7d-4c1e-9b0a-5d2e8f4a1c3b",
  "inbox_item": "c0a8012e-7f3b-4b6e-9d21-2f6a3e9b7c10",
  "app": "helpdesk",
  "app_name": "Helpdesk",
  "kind": "ticket_updated",
  "approval": false,
  "title": "Ticket updated",
  "body": "Ticket 42 was updated: the printer on floor 2 is fixed.",
  "link": "https://helpdesk.example.com/tickets/42",
  "tag": "ticket-42"
}
```

Plain sends (`POST /v1/messages` with `to.user`) carry the same fields with `inbox_item: null`, `kind: null` and
`approval: false`. For a `sensitive` item, `title` is the app name and `body` is "New item in <app name>". Approvals
and notifications with `urgency: "high"` are pushed with urgency `high`. Always show a notification for every push (iOS stops delivering to web apps that
do not). On tap: mark the item read (5) through your backend, then open `link` (or your inbox when it is null).

## 4. Inbox

```http
GET /v1/inbox?user=3f1c2b9e-0000-4000-8000-0000000000c1&limit=30&cursor=eyJ0Ijo...&unread=1&app=helpdesk&approval=1
Authorization: Bearer rb_launcher_...
```

| Query | Default | Meaning |
| --- | --- | --- |
| `user` | required | The person. |
| `limit` | `30` | 1–100. |
| `cursor` | none | `next_cursor` of the previous page. |
| `unread` | off | `1`: unread items only. |
| `app` | all | Only this app's items. |
| `approval` | all | `1`: approvals only. |

`200`, newest first:

```json
{
  "items": [
    {
      "id": "c0a8012e-7f3b-4b6e-9d21-2f6a3e9b7c10",
      "notification": "6f1c2b9e-3a7d-4c1e-9b0a-5d2e8f4a1c3b",
      "app": "helpdesk",
      "app_name": "Helpdesk",
      "kind": "ticket_updated",
      "approval": false,
      "title": "Ticket updated",
      "text": "Ticket 42 was updated: the printer on floor 2 is fixed.",
      "link": "https://helpdesk.example.com/tickets/42",
      "group": "ticket-42",
      "created_at": "2026-12-14T09:30:00.000Z",
      "read_at": null
    }
  ],
  "unread_count": 4,
  "next_cursor": "eyJ0IjoiMjAyNi0xMi0xNFQwOTozMDowMC4wMDBaIiwiaWQiOiJjMGE4In0"
}
```

`unread_count` counts all the person's unread items (ignoring `app`/`approval`/`cursor`), for the badge.
`next_cursor` is `null` on the last page; a cursor RelayBoss did not give out is `400 invalid_cursor`. Items older than the content retention (90 days by default) have
`title` and `text` replaced by `null`; show "removed".

Live updates: RelayBoss POSTs signed webhooks `inbox.created` and `inbox.read`
(`{ "id", "type", "created_at", "data": { "user", "item": <inbox item>, "unread_count" } }`, same signature
scheme as status webhooks, plus `"object": "event"`) to the front app's status webhook URL, so it can update its
badge without polling. The front app is every enabled app with an active `inbox:proxy` key and a status webhook URL.
`read-all` and the sending app's group read (`POST /v1/notifications/read`) send one `inbox.read` per item they marked.

## 5. Mark read

One item:

```http
POST /v1/inbox/c0a8012e-7f3b-4b6e-9d21-2f6a3e9b7c10/read
Authorization: Bearer rb_launcher_...
Content-Type: application/json

{ "user": "3f1c2b9e-0000-4000-8000-0000000000c1" }
```

`200`: `{ "item": <inbox item with read_at set>, "unread_count": 3 }`. Safe to repeat (keeps the first `read_at`).
`404 not_found` when the item is not this person's.

All (optionally one app's):

```http
POST /v1/inbox/read-all
Authorization: Bearer rb_launcher_...
Content-Type: application/json

{ "user": "3f1c2b9e-0000-4000-8000-0000000000c1", "app": "helpdesk" }
```

`200`: `{ "marked": 4, "unread_count": 0 }`.

## Typed client

[`@relayboss/client`](../packages/client/src/index.ts) has `pushPublicKey()`, `registerDevice()`, `listDevices()`,
`removeDevice()` and `unregisterDevice()` for devices; `sendNotification()`, `getNotification()`,
`markNotificationRead()` and `markNotificationsRead({ user, group })` for sending apps; `listInbox()`, `markInboxRead()` and `markAllInboxRead()` for the inbox.
`verifyWebhook<WebhookEvent | InboxWebhookEvent>()` verifies inbox events too, and `PushPayload` types what the service
worker receives.
