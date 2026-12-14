import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { PlusIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { CheckboxList } from "@/components/checkbox-list";
import { ConfirmDialog, type ConfirmRequest } from "@/components/confirm-dialog";
import { PageHeader } from "@/components/page-header";
import { ResponsiveDialog, ResponsiveDialogFooter } from "@/components/responsive-dialog";
import { SecretDialog, type OneTimeSecret } from "@/components/secret-dialog";
import { WebhookDeliveries } from "@/components/webhook-deliveries";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Empty, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { api, unwrap, type AppItem } from "@/lib/api";
import { fmtRelative, fmtTime, linkOriginOf } from "@/lib/format";
import { cardActionStack, cardHeaderStack } from "@/lib/responsive";
import { AppStatusBadge } from "@/pages/Apps";

const KEY_SCOPES = ["messages:send", "messages:read", "attachments:write", "opt-outs:read", "opt-outs:write", "inbox:proxy"] as const;
/** inbox:proxy (people's push devices) is only for the one app that fronts people, so new keys never get it by default. */
const DEFAULT_KEY_SCOPES = KEY_SCOPES.filter((s) => s !== "inbox:proxy");
/** Channels recipients can opt out of (addressed by phone or email). */
const CHANNELS = ["whatsapp", "sms", "email"] as const;
/** Channels an API key can be limited to. */
const KEY_CHANNELS = ["whatsapp", "sms", "email", "push"] as const;
type KeyScope = (typeof KEY_SCOPES)[number];
type Channel = (typeof CHANNELS)[number];
type KeyChannel = (typeof KEY_CHANNELS)[number];
type KeyItem = AppItem["keys"][number];
type SenderItem = AppItem["senders"][number];

/** Shared by every section: a confirmation and a one-time secret, both owned by the page. */
interface PageActions {
  confirm: (r: ConfirmRequest) => void;
  reveal: (s: OneTimeSecret) => void;
}

/** One mutation that refreshes the app list (and so this page) when it succeeds. */
function useAppMutation<T, A = void>(fn: (arg: A) => Promise<T>, onSuccess?: (res: T) => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: (res) => {
      void qc.invalidateQueries({ queryKey: ["apps"] });
      onSuccess?.(res);
    },
  });
}

function ErrorAlert({ error }: { error: Error | null | undefined }) {
  if (!error) return null;
  return (
    <Alert variant="destructive">
      <AlertDescription>{error.message}</AlertDescription>
    </Alert>
  );
}

function Field({ id, label, children }: { id?: string; label: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor={id}>{label}</Label>
      {children}
    </div>
  );
}

export function AppDetailPage() {
  const { id = "" } = useParams();
  const list = useQuery({ queryKey: ["apps"], queryFn: async () => unwrap(await api.apps.$get()) });
  const app = list.data?.items.find((a) => a.id === id);
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const [secret, setSecret] = useState<OneTimeSecret | null>(null);
  const actions: PageActions = { confirm: setConfirm, reveal: setSecret };

  if (list.isPending) {
    return (
      <div className="flex flex-col gap-4">
        <Skeleton className="h-9 w-64" />
        <Skeleton className="h-48 w-full" />
        <Skeleton className="h-48 w-full" />
      </div>
    );
  }
  if (list.error) return <ErrorAlert error={list.error} />;
  if (!app) {
    return (
      <Empty className="border">
        <EmptyHeader>
          <EmptyTitle>App not found</EmptyTitle>
        </EmptyHeader>
      </Empty>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title={app.name}
        description={
          <span className="flex items-center gap-2">
            <span className="font-mono">{app.id}</span>
            <AppStatusBadge app={app} />
          </span>
        }
        actions={<EnableToggle app={app} actions={actions} />}
      />

      <div className="grid gap-4 lg:grid-cols-2">
        <GeneralCard key={`g-${app.name}-${app.rateLimitPerMinute}`} app={app} />
        <WebhookCard key={`w-${app.statusWebhookUrl}`} app={app} actions={actions} />
      </div>
      {app.statusWebhookUrl && (
        <Card>
          <CardContent>
            <WebhookDeliveries appId={app.id} />
          </CardContent>
        </Card>
      )}
      <KeysCard app={app} actions={actions} />
      <SendersCard app={app} actions={actions} />
      <EmailLayoutCard key={`e-${JSON.stringify(app.emailLayout)}`} app={app} />
      <OptOutSettingsCard key={`o-${app.optOutLockedChannels.join(",")}`} app={app} />
      <DangerCard app={app} actions={actions} />

      <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} />
      <SecretDialog secret={secret} onDone={() => setSecret(null)} />
    </div>
  );
}

function EnableToggle({ app, actions }: { app: AppItem; actions: PageActions }) {
  const toggle = useAppMutation(async (disabled: boolean) =>
    unwrap(await api.apps[":id"].$patch({ param: { id: app.id }, json: { disabled } })),
  );
  if (!app.disabled) {
    return (
      <Button
        variant="outline"
        disabled={toggle.isPending}
        onClick={() =>
          actions.confirm({
            title: `Disable ${app.name}?`,
            description: "Its keys stop working until you enable it again.",
            action: "Disable",
            destructive: true,
            onConfirm: () => toggle.mutate(true),
          })
        }
      >
        Disable app
      </Button>
    );
  }
  return (
    <Button disabled={toggle.isPending} onClick={() => toggle.mutate(false)}>
      Enable app
    </Button>
  );
}

function GeneralCard({ app }: { app: AppItem }) {
  const [name, setName] = useState(app.name);
  const [rate, setRate] = useState(String(app.rateLimitPerMinute));
  const [origin, setOrigin] = useState(app.linkOrigin ?? "");
  const rateNum = Number.parseInt(rate, 10);
  const originTrimmed = origin.trim();
  // A pasted page URL is fine: only its origin is kept.
  const originValue = originTrimmed ? linkOriginOf(originTrimmed) : null;
  const originOk = originTrimmed === "" || originValue !== null;
  const changed = name.trim() !== app.name || rateNum !== app.rateLimitPerMinute || (originValue ?? "") !== (app.linkOrigin ?? "");
  const save = useAppMutation(
    async () =>
      unwrap(
        await api.apps[":id"].$patch({
          param: { id: app.id },
          json: { name: name.trim(), rateLimitPerMinute: rateNum, linkOrigin: originValue },
        }),
      ),
    (res) => setOrigin(res.linkOrigin ?? ""),
  );
  const originHint = !originOk
    ? "Not an http(s) address, e.g. https://app.example.com"
    : originValue && originValue !== originTrimmed.replace(/\/$/, "")
      ? `Saved as ${originValue} (scheme and host only).`
      : "Links in this app's notifications must start with it. Empty: notifications carry no links.";
  return (
    <Card>
      <CardHeader>
        <CardTitle>General</CardTitle>
      </CardHeader>
      <form
        className="contents"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <CardContent className="flex flex-col gap-4">
          <Field id="app-name" label="Name *">
            <Input id="app-name" value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field id="app-rate" label="Rate limit (messages per minute) *">
            <Input id="app-rate" type="number" min={1} max={100000} value={rate} onChange={(e) => setRate(e.target.value)} />
          </Field>
          <Field id="app-link-origin" label="Notification link origin">
            <Input
              id="app-link-origin"
              type="url"
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              placeholder="https://app.example.com"
              aria-invalid={!originOk || undefined}
              aria-describedby="app-link-origin-hint"
              value={origin}
              onChange={(e) => setOrigin(e.target.value)}
            />
            <p id="app-link-origin-hint" className={originOk ? "text-sm text-muted-foreground" : "text-sm text-destructive"}>
              {originHint}
            </p>
          </Field>
          <ErrorAlert error={save.error} />
        </CardContent>
        <CardFooter className="mt-auto">
          <Button type="submit" disabled={save.isPending || !changed || !name.trim() || !(rateNum >= 1) || !originOk}>
            Save
          </Button>
        </CardFooter>
      </form>
    </Card>
  );
}

function WebhookCard({ app, actions }: { app: AppItem; actions: PageActions }) {
  const [url, setUrl] = useState(app.statusWebhookUrl ?? "");
  const trimmed = url.trim();
  const httpsOk = trimmed === "" || /^https:\/\/\S+$/i.test(trimmed);
  const changed = trimmed !== (app.statusWebhookUrl ?? "");
  const save = useAppMutation(async (value: string | null) =>
    unwrap(await api.apps[":id"].$patch({ param: { id: app.id }, json: { statusWebhookUrl: value } })),
  );
  const test = useMutation({
    mutationFn: async () => unwrap(await api.apps[":id"]["webhook-test"].$post({ param: { id: app.id } })),
  });
  const rotate = useAppMutation(
    async () => unwrap(await api.apps[":id"]["webhook-secret"].$post({ param: { id: app.id } })),
    (res) => actions.reveal({ title: "New webhook signing secret", noun: "secret", value: res.webhookSecret }),
  );
  const result = test.data;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Status webhook</CardTitle>
        <CardDescription>Signed delivery events are POSTed here.</CardDescription>
      </CardHeader>
      <form
        className="contents"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate(trimmed || null);
        }}
      >
        <CardContent className="flex flex-col gap-4">
          <Field id="webhook-url" label="URL (https)">
            <Input
              id="webhook-url"
              type="url"
              inputMode="url"
              placeholder="https://app.example.com/hooks/relayboss"
              aria-invalid={!httpsOk || undefined}
              value={url}
              onChange={(e) => setUrl(e.target.value)}
            />
            {!httpsOk && <p className="text-sm text-destructive">Must start with https://</p>}
          </Field>
          {result && (
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span>Test:</span>
              <Badge variant={result.ok ? "secondary" : "destructive"}>{result.status ?? "No answer"}</Badge>
              <span className="text-muted-foreground">{result.error ?? `${result.durationMs} ms`}</span>
            </div>
          )}
          <ErrorAlert error={save.error ?? test.error ?? rotate.error} />
        </CardContent>
        <CardFooter className="mt-auto flex flex-wrap gap-2">
          <Button type="submit" disabled={save.isPending || !changed || !httpsOk}>
            Save
          </Button>
          <Button type="button" variant="outline" disabled={!app.statusWebhookUrl || changed || test.isPending} onClick={() => test.mutate()}>
            {test.isPending ? "Sending…" : "Send test"}
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={rotate.isPending}
            onClick={() =>
              actions.confirm({
                title: "Rotate the signing secret?",
                description: "The current secret stops working at once. Update the app with the new one.",
                action: "Rotate",
                destructive: true,
                onConfirm: () => rotate.mutate(),
              })
            }
          >
            Rotate secret
          </Button>
          {app.statusWebhookUrl && (
            <Button
              type="button"
              variant="ghost"
              className="sm:ml-auto"
              disabled={save.isPending}
              onClick={() =>
                actions.confirm({
                  title: "Remove the webhook?",
                  description: "The app stops receiving delivery events.",
                  action: "Remove",
                  destructive: true,
                  onConfirm: () => save.mutate(null),
                })
              }
            >
              Remove
            </Button>
          )}
        </CardFooter>
      </form>
    </Card>
  );
}

function KeysCard({ app, actions }: { app: AppItem; actions: PageActions }) {
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<KeyItem | null>(null);
  const revoke = useAppMutation(async (keyId: string) =>
    unwrap(await api.apps[":id"].keys[":keyId"].$delete({ param: { id: app.id, keyId } })),
  );
  const askRevoke = (k: KeyItem) =>
    actions.confirm({
      title: `Revoke ${k.name}?`,
      description: "Requests with this key fail at once. This cannot be undone.",
      action: "Revoke",
      destructive: true,
      onConfirm: () => revoke.mutate(k.id),
    });
  const keyActions = (k: KeyItem) =>
    k.revokedAt ? (
      <Badge variant="outline">Revoked</Badge>
    ) : (
      <>
        <Button variant="ghost" size="sm" onClick={() => setEditing(k)}>
          Edit
        </Button>
        <Button variant="ghost" size="sm" onClick={() => askRevoke(k)}>
          Revoke
        </Button>
      </>
    );
  const scopes = (k: KeyItem) => (
    <div className="flex flex-wrap gap-1">
      {k.scopes.map((s) => (
        <Badge key={s} variant="outline">
          {s}
        </Badge>
      ))}
      {k.allowedChannels?.length ? <Badge variant="secondary">{k.allowedChannels.join(", ")} only</Badge> : null}
    </div>
  );

  return (
    <Card>
      <CardHeader className={cardHeaderStack}>
        <CardTitle>API keys</CardTitle>
        <CardAction className={cardActionStack}>
          <Button variant="outline" size="sm" onClick={() => setCreating(true)}>
            <PlusIcon />
            New key
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-2">
        {app.keys.length === 0 && <p className="text-sm text-muted-foreground">No keys.</p>}

        <ul className="flex flex-col divide-y lg:hidden">
          {app.keys.map((k) => (
            <li key={k.id} className="flex flex-col gap-2 py-3 first:pt-0">
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="truncate font-medium">{k.name}</div>
                  <div className="font-mono text-xs text-muted-foreground">{k.prefix}…</div>
                </div>
              </div>
              {scopes(k)}
              <div className="text-xs text-muted-foreground">
                Created {fmtTime(k.createdAt)} · {k.lastUsedAt ? `used ${fmtRelative(k.lastUsedAt)}` : "never used"}
              </div>
              <div className="flex gap-2">{keyActions(k)}</div>
            </li>
          ))}
        </ul>

        {app.keys.length > 0 && (
          <Table className="max-lg:hidden">
            <TableHeader>
              <TableRow>
                <TableHead>Key</TableHead>
                <TableHead>Scopes</TableHead>
                <TableHead>Created</TableHead>
                <TableHead>Last used</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {app.keys.map((k) => (
                <TableRow key={k.id} className={k.revokedAt ? "text-muted-foreground" : undefined}>
                  <TableCell>
                    <div className="font-mono">{k.prefix}…</div>
                    <div className="text-xs text-muted-foreground">{k.name}</div>
                  </TableCell>
                  <TableCell>{scopes(k)}</TableCell>
                  <TableCell title={fmtTime(k.createdAt)}>{fmtRelative(k.createdAt)}</TableCell>
                  <TableCell title={k.lastUsedAt ? fmtTime(k.lastUsedAt) : undefined}>
                    {k.lastUsedAt ? fmtRelative(k.lastUsedAt) : "Never"}
                  </TableCell>
                  <TableCell className="text-right">{keyActions(k)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
        <ErrorAlert error={revoke.error} />
      </CardContent>

      {creating && (
        <KeyDialog
          app={app}
          onClose={() => setCreating(false)}
          onCreated={(key) => actions.reveal({ title: "New API key", noun: "key", value: key })}
        />
      )}
      {editing && <KeyDialog app={app} editing={editing} onClose={() => setEditing(null)} />}
    </Card>
  );
}

/** New key, or edit an existing key's name, scopes and channels. */
function KeyDialog({
  app,
  editing,
  onClose,
  onCreated,
}: {
  app: AppItem;
  editing?: KeyItem;
  onClose: () => void;
  onCreated?: (key: string) => void;
}) {
  const [name, setName] = useState(editing?.name ?? "");
  const [scopes, setScopes] = useState<KeyScope[]>((editing?.scopes as KeyScope[] | undefined) ?? [...DEFAULT_KEY_SCOPES]);
  const [channels, setChannels] = useState<KeyChannel[]>((editing?.allowedChannels as KeyChannel[] | null | undefined) ?? []);
  const save = useAppMutation(
    async () => {
      const json = { name: name.trim(), scopes, allowedChannels: channels.length ? channels : null };
      if (editing) {
        await unwrap(await api.apps[":id"].keys[":keyId"].$patch({ param: { id: app.id, keyId: editing.id }, json }));
        return null;
      }
      return (await unwrap(await api.apps[":id"].keys.$post({ param: { id: app.id }, json }))).key;
    },
    (key) => {
      onClose();
      if (key) onCreated?.(key);
    },
  );

  return (
    <ResponsiveDialog open onClose={onClose} title={editing ? `Edit key ${editing.prefix}…` : "New API key"}>
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <Field id="key-name" label="Name *">
          <Input id="key-name" placeholder="production" value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="Scopes *">
          <CheckboxList idPrefix="key-scope" options={KEY_SCOPES} value={scopes} onChange={setScopes} />
        </Field>
        <Field label="Channels (none = all)">
          <CheckboxList idPrefix="key-channel" options={KEY_CHANNELS} value={channels} onChange={setChannels} />
        </Field>
        <ErrorAlert error={save.error} />
        <ResponsiveDialogFooter>
          <Button type="submit" disabled={save.isPending || !name.trim() || scopes.length === 0}>
            {editing ? "Save" : "Create key"}
          </Button>
        </ResponsiveDialogFooter>
      </form>
    </ResponsiveDialog>
  );
}

function SendersCard({ app, actions }: { app: AppItem; actions: PageActions }) {
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<SenderItem | null>(null);
  const makeDefault = useAppMutation(async (senderId: string) =>
    unwrap(await api.apps[":id"].senders[":senderId"].default.$post({ param: { id: app.id, senderId } })),
  );
  const remove = useAppMutation(async (senderId: string) =>
    unwrap(await api.apps[":id"].senders[":senderId"].$delete({ param: { id: app.id, senderId } })),
  );
  const senderActions = (s: SenderItem) => (
    <>
      {s.channel === "email" && (
        <Button variant="ghost" size="sm" onClick={() => setEditing(s)}>
          Edit
        </Button>
      )}
      {!s.isDefault && (
        <Button variant="ghost" size="sm" onClick={() => makeDefault.mutate(s.id)}>
          Make default
        </Button>
      )}
      <Button
        variant="ghost"
        size="sm"
        onClick={() =>
          actions.confirm({
            title: `Remove ${s.value}?`,
            description: "The app can no longer send as this sender.",
            action: "Remove",
            destructive: true,
            onConfirm: () => remove.mutate(s.id),
          })
        }
      >
        Remove
      </Button>
    </>
  );

  return (
    <Card>
      <CardHeader className={cardHeaderStack}>
        <CardTitle>Senders</CardTitle>
        <CardDescription>Without senders, the global defaults are used.</CardDescription>
        <CardAction className={cardActionStack}>
          <Button variant="outline" size="sm" onClick={() => setAdding(true)}>
            <PlusIcon />
            Add sender
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-6">
        <WhatsAppSenderForm key={app.whatsappSender ?? ""} app={app} />

        <ul className="flex flex-col divide-y lg:hidden">
          {app.senders.map((s) => (
            <li key={s.id} className="flex flex-col gap-1 py-3 first:pt-0">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="outline">{s.channel === "email" ? "Email" : "SMS"}</Badge>
                <span className="font-mono break-all">{s.value}</span>
                {s.isDefault && <Badge variant="secondary">Default</Badge>}
              </div>
              {(s.displayName || s.replyTo) && (
                <div className="text-xs text-muted-foreground">
                  {[s.displayName, s.replyTo && `reply-to ${s.replyTo}`].filter(Boolean).join(" · ")}
                </div>
              )}
              <div className="flex flex-wrap gap-2">{senderActions(s)}</div>
            </li>
          ))}
        </ul>

        {app.senders.length > 0 && (
          <Table className="max-lg:hidden">
            <TableHeader>
              <TableRow>
                <TableHead>Sender</TableHead>
                <TableHead>Channel</TableHead>
                <TableHead>Display name</TableHead>
                <TableHead>Reply-to</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {app.senders.map((s) => (
                <TableRow key={s.id}>
                  <TableCell className="font-mono">
                    {s.value} {s.isDefault && <Badge variant="secondary">Default</Badge>}
                  </TableCell>
                  <TableCell>{s.channel === "email" ? "Email" : "SMS"}</TableCell>
                  <TableCell>{s.displayName ?? ""}</TableCell>
                  <TableCell>{s.replyTo ?? ""}</TableCell>
                  <TableCell className="text-right">{senderActions(s)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
        <ErrorAlert error={makeDefault.error ?? remove.error} />
      </CardContent>
      {adding && <NewSenderDialog appId={app.id} onClose={() => setAdding(false)} />}
      {editing && <EditSenderDialog appId={app.id} sender={editing} onClose={() => setEditing(null)} />}
    </Card>
  );
}

function WhatsAppSenderForm({ app }: { app: AppItem }) {
  const [value, setValue] = useState(app.whatsappSender ?? "");
  const save = useAppMutation(async () =>
    unwrap(await api.apps[":id"]["whatsapp-sender"].$put({ param: { id: app.id }, json: { whatsappSender: value.trim() || null } })),
  );
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      <Label htmlFor="wa-sender">WhatsApp instance (empty = global)</Label>
      <div className="flex gap-2">
        <Input id="wa-sender" className="sm:max-w-sm" value={value} onChange={(e) => setValue(e.target.value)} />
        <Button type="submit" variant="outline" disabled={save.isPending || value.trim() === (app.whatsappSender ?? "")}>
          Save
        </Button>
      </div>
      <ErrorAlert error={save.error} />
    </form>
  );
}

function EditSenderDialog({ appId, sender, onClose }: { appId: string; sender: SenderItem; onClose: () => void }) {
  const [displayName, setDisplayName] = useState(sender.displayName ?? "");
  const [replyTo, setReplyTo] = useState(sender.replyTo ?? "");
  const save = useAppMutation(
    async () =>
      unwrap(
        await api.apps[":id"].senders[":senderId"].$patch({
          param: { id: appId, senderId: sender.id },
          json: { displayName: displayName.trim() || null, replyTo: replyTo.trim() || null },
        }),
      ),
    onClose,
  );
  return (
    <ResponsiveDialog open onClose={onClose} title={sender.value}>
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <Field id="edit-sender-name" label="Display name">
          <Input id="edit-sender-name" value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
        </Field>
        <Field id="edit-sender-reply" label="Reply-to">
          <Input id="edit-sender-reply" type="email" value={replyTo} onChange={(e) => setReplyTo(e.target.value)} />
        </Field>
        <ErrorAlert error={save.error} />
        <ResponsiveDialogFooter>
          <Button type="submit" disabled={save.isPending}>
            Save
          </Button>
        </ResponsiveDialogFooter>
      </form>
    </ResponsiveDialog>
  );
}

function NewSenderDialog({ appId, onClose }: { appId: string; onClose: () => void }) {
  const options = useQuery({ queryKey: ["sender-options"], queryFn: async () => unwrap(await api["sender-options"].$get()) });
  const [channel, setChannel] = useState<"email" | "sms">("email");
  const [value, setValue] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [replyTo, setReplyTo] = useState("");
  const [isDefault, setIsDefault] = useState(false);
  const create = useAppMutation(
    async () =>
      unwrap(
        await api.apps[":id"].senders.$post({
          param: { id: appId },
          json:
            channel === "email"
              ? { channel, value, displayName: displayName || null, replyTo: replyTo || null, isDefault }
              : { channel, value, isDefault },
        }),
      ),
    onClose,
  );
  const smsIds = options.data?.smsSenderIds ?? null;

  return (
    <ResponsiveDialog open onClose={onClose} title="Add sender">
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          create.mutate();
        }}
      >
        <Field id="sender-channel" label="Channel">
          <NativeSelect
            id="sender-channel"
            value={channel}
            onChange={(e) => {
              setChannel(e.target.value as "email" | "sms");
              setValue("");
            }}
          >
            <NativeSelectOption value="email">Email</NativeSelectOption>
            <NativeSelectOption value="sms">SMS</NativeSelectOption>
          </NativeSelect>
        </Field>

        {channel === "email" ? (
          <>
            <Field id="sender-address" label="From address *">
              <Input id="sender-address" placeholder="hr@example.com" value={value} onChange={(e) => setValue(e.target.value)} />
              {options.data && (
                <p className="text-sm text-muted-foreground">Domains: {options.data.emailDomains.join(", ") || "none"}</p>
              )}
            </Field>
            <Field id="sender-name" label="Display name">
              <Input id="sender-name" placeholder="HR" value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
            </Field>
            <Field id="sender-reply" label="Reply-to">
              <Input id="sender-reply" value={replyTo} onChange={(e) => setReplyTo(e.target.value)} />
            </Field>
          </>
        ) : (
          <Field id="sender-id" label="Sender ID *">
            {smsIds && smsIds.length > 0 ? (
              <NativeSelect id="sender-id" value={value} onChange={(e) => setValue(e.target.value)}>
                <NativeSelectOption value="">Choose…</NativeSelectOption>
                {smsIds.map((s) => (
                  <NativeSelectOption key={s.name} value={s.name} disabled={s.status !== "approved"}>
                    {s.name}
                    {s.status !== "approved" ? ` (${s.status})` : ""}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            ) : (
              <Input id="sender-id" placeholder="Example" value={value} onChange={(e) => setValue(e.target.value)} />
            )}
            {options.data?.smsSenderIdsError && (
              <p className="text-sm text-muted-foreground">Could not list sender IDs: {options.data.smsSenderIdsError}</p>
            )}
          </Field>
        )}

        <CheckboxList
          idPrefix="sender-default"
          options={["Default for this channel"] as const}
          value={isDefault ? ["Default for this channel"] : []}
          onChange={(v) => setIsDefault(v.length > 0)}
        />
        <ErrorAlert error={create.error} />
        <ResponsiveDialogFooter>
          <Button type="submit" disabled={create.isPending || !value.trim()}>
            Add sender
          </Button>
        </ResponsiveDialogFooter>
      </form>
    </ResponsiveDialog>
  );
}

/** The app's default email header/footer for text and Markdown emails. */
function EmailLayoutCard({ app }: { app: AppItem }) {
  const initial = {
    name: app.emailLayout?.header?.name ?? "",
    logoUrl: app.emailLayout?.header?.logoUrl ?? "",
    href: app.emailLayout?.header?.href ?? "",
    footer: app.emailLayout?.footer ?? "",
  };
  const [v, setV] = useState(initial);
  const changed = (Object.keys(initial) as (keyof typeof initial)[]).some((k) => v[k] !== initial[k]);
  const save = useAppMutation(async () => {
    const header = { name: v.name.trim() || undefined, logoUrl: v.logoUrl.trim() || undefined, href: v.href.trim() || undefined };
    const emailLayout = header.name || header.logoUrl || v.footer.trim() ? { header, footer: v.footer.trim() || null } : null;
    return unwrap(await api.apps[":id"]["email-layout"].$put({ param: { id: app.id }, json: { emailLayout } }));
  });
  const field = (k: keyof typeof initial) => ({
    id: `el-${k}`,
    value: v[k],
    onChange: (e: { target: { value: string } }) => setV({ ...v, [k]: e.target.value }),
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle>Email header and footer</CardTitle>
        <CardDescription>Default for text and Markdown emails. Empty = none.</CardDescription>
      </CardHeader>
      <form
        className="contents"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <CardContent className="flex flex-col gap-4">
          <div className="grid gap-4 sm:grid-cols-3">
            <Field id="el-name" label="Header name">
              <Input {...field("name")} />
            </Field>
            <Field id="el-logoUrl" label="Logo URL (https)">
              <Input type="url" {...field("logoUrl")} />
            </Field>
            <Field id="el-href" label="Header link">
              <Input type="url" {...field("href")} />
            </Field>
          </div>
          <Field id="el-footer" label="Footer (Markdown)">
            <Textarea rows={2} {...field("footer")} />
          </Field>
          <ErrorAlert error={save.error} />
        </CardContent>
        <CardFooter>
          <Button type="submit" disabled={save.isPending || !changed}>
            Save
          </Button>
        </CardFooter>
      </form>
    </Card>
  );
}

const CHANNEL_NAMES: Record<Channel, string> = { whatsapp: "WhatsApp", sms: "SMS", email: "Email" };

/** Which channels recipients may opt out of for this app; the others ignore opt-outs (one-time codes, alerts). */
function OptOutSettingsCard({ app }: { app: AppItem }) {
  const initial = CHANNELS.filter((c) => !app.optOutLockedChannels.includes(c));
  const [allowed, setAllowed] = useState<Channel[]>(initial);
  const changed = initial.length !== allowed.length || initial.some((c) => !allowed.includes(c));
  const save = useAppMutation(async () =>
    unwrap(
      await api.apps[":id"].$patch({
        param: { id: app.id },
        json: { optOutLockedChannels: CHANNELS.filter((c) => !allowed.includes(c)) },
      }),
    ),
  );
  const locked = CHANNELS.filter((c) => !allowed.includes(c));

  return (
    <Card>
      <CardHeader className={cardHeaderStack}>
        <CardTitle>Opt-outs</CardTitle>
        <CardDescription>Channels recipients can opt out of for this app. Untick a channel for one-time codes or alerts that must arrive.</CardDescription>
        <CardAction className={cardActionStack}>
          <Button variant="outline" size="sm" nativeButton={false} render={<Link to={`/opt-outs?app=${encodeURIComponent(app.id)}`} />}>
            View opt-outs
          </Button>
        </CardAction>
      </CardHeader>
      <form
        className="contents"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <CardContent className="flex flex-col gap-3">
          <CheckboxList idPrefix="opt-out-allowed" options={CHANNELS} value={allowed} onChange={setAllowed} />
          {locked.length > 0 && (
            <p className="text-sm text-muted-foreground">
              {locked.map((c) => CHANNEL_NAMES[c]).join(" and ")}: opt-outs (this app's and global ones) are ignored, and the app cannot add them.
            </p>
          )}
          <ErrorAlert error={save.error} />
        </CardContent>
        <CardFooter>
          <Button type="submit" disabled={save.isPending || !changed}>
            Save
          </Button>
        </CardFooter>
      </form>
    </Card>
  );
}

function DangerCard({ app, actions }: { app: AppItem; actions: PageActions }) {
  const navigate = useNavigate();
  const remove = useAppMutation(
    async () => unwrap(await api.apps[":id"].$delete({ param: { id: app.id } })),
    () => navigate("/apps"),
  );
  return (
    <Card>
      <CardHeader className={cardHeaderStack}>
        <CardTitle>Delete app</CardTitle>
        <CardDescription>Only apps that never sent a message. Otherwise disable it.</CardDescription>
        <CardAction className={cardActionStack}>
          <Button
            variant="destructive"
            size="sm"
            disabled={remove.isPending}
            onClick={() =>
              actions.confirm({
                title: `Delete ${app.name}?`,
                description: "Its keys and senders are deleted too. This cannot be undone.",
                action: "Delete",
                destructive: true,
                onConfirm: () => remove.mutate(),
              })
            }
          >
            Delete
          </Button>
        </CardAction>
      </CardHeader>
      {remove.error && (
        <CardContent>
          <ErrorAlert error={remove.error} />
        </CardContent>
      )}
    </Card>
  );
}
