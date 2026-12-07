import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { CheckboxList } from "@/components/checkbox-list";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api, unwrap, type AppItem } from "@/lib/api";

const KEY_SCOPES = ["messages:send", "messages:read", "attachments:write"] as const;
const CHANNELS = ["whatsapp", "sms", "email"] as const;
type KeyScope = (typeof KEY_SCOPES)[number];
type Channel = (typeof CHANNELS)[number];

export function AppsPage() {
  const list = useQuery({ queryKey: ["apps"], queryFn: async () => unwrap(await api.apps.$get()) });
  const [creating, setCreating] = useState(false);
  const [keyFor, setKeyFor] = useState<string | null>(null);
  const [senderFor, setSenderFor] = useState<string | null>(null);
  const [secret, setSecret] = useState<{ title: string; value: string } | null>(null);

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between">
        <p className="text-muted-foreground">
          Apps call the API with their own keys and send as their own senders. Templates are namespaced by app id.
        </p>
        <Button onClick={() => setCreating(true)}>New app</Button>
      </div>

      {secret && (
        <Alert>
          <AlertTitle>{secret.title} (shown once)</AlertTitle>
          <AlertDescription className="font-mono break-all">{secret.value}</AlertDescription>
        </Alert>
      )}
      {list.error && (
        <Alert variant="destructive">
          <AlertDescription>{list.error.message}</AlertDescription>
        </Alert>
      )}

      {list.data?.items.map((a) => (
        <Card key={a.id}>
          <CardHeader>
            <CardTitle>
              {a.name} <Badge variant="outline">{a.id}</Badge> {a.disabled && <Badge variant="destructive">disabled</Badge>}
            </CardTitle>
            <CardDescription>
              {a.rateLimitPerMinute}/min · webhook: {a.statusWebhookUrl ?? "none"} · templates:{" "}
              {a.allowedTemplates?.length ? a.allowedTemplates.join(", ") : `${a.id}.*`}
            </CardDescription>
            <CardAction className="flex gap-2">
              <Button variant="outline" size="sm" onClick={() => setSenderFor(a.id)}>
                Add sender
              </Button>
              <Button variant="outline" size="sm" onClick={() => setKeyFor(a.id)}>
                New key
              </Button>
            </CardAction>
          </CardHeader>
          <CardContent className="flex flex-col gap-6">
            <SendersTable app={a} />
            <WhatsAppSenderForm app={a} />
            <KeysTable app={a} />
          </CardContent>
        </Card>
      ))}

      <NewAppDialog
        open={creating}
        onClose={() => setCreating(false)}
        onCreated={(webhookSecret) => setSecret({ title: "Webhook signing secret", value: webhookSecret })}
      />
      {keyFor && (
        <NewKeyDialog appId={keyFor} onClose={() => setKeyFor(null)} onCreated={(key) => setSecret({ title: "New API key", value: key })} />
      )}
      {senderFor && <NewSenderDialog appId={senderFor} onClose={() => setSenderFor(null)} />}
    </div>
  );
}

function SendersTable({ app }: { app: AppItem }) {
  const qc = useQueryClient();
  const makeDefault = useMutation({
    mutationFn: async (senderId: string) =>
      unwrap(await api.apps[":id"].senders[":senderId"].default.$post({ param: { id: app.id, senderId } })),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["apps"] }),
  });
  const remove = useMutation({
    mutationFn: async (senderId: string) => unwrap(await api.apps[":id"].senders[":senderId"].$delete({ param: { id: app.id, senderId } })),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["apps"] }),
  });

  return (
    <div className="flex flex-col gap-2">
      <h3 className="font-medium">Senders</h3>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Channel</TableHead>
            <TableHead>Sender</TableHead>
            <TableHead>Display name</TableHead>
            <TableHead>Reply-to</TableHead>
            <TableHead />
          </TableRow>
        </TableHeader>
        <TableBody>
          {app.senders.map((s) => (
            <TableRow key={s.id}>
              <TableCell>{s.channel}</TableCell>
              <TableCell className="font-mono">
                {s.value} {s.isDefault && <Badge variant="secondary">default</Badge>}
              </TableCell>
              <TableCell>{s.displayName ?? ""}</TableCell>
              <TableCell>{s.replyTo ?? ""}</TableCell>
              <TableCell className="text-right">
                {!s.isDefault && (
                  <Button variant="ghost" size="sm" onClick={() => makeDefault.mutate(s.id)}>
                    Make default
                  </Button>
                )}
                <Button variant="ghost" size="sm" onClick={() => remove.mutate(s.id)}>
                  Remove
                </Button>
              </TableCell>
            </TableRow>
          ))}
          {app.senders.length === 0 && (
            <TableRow>
              <TableCell colSpan={5}>No senders: the global EMAIL_FROM and MSGOWL_SENDER_ID are used.</TableCell>
            </TableRow>
          )}
        </TableBody>
      </Table>
      {(makeDefault.error ?? remove.error) && (
        <Alert variant="destructive">
          <AlertDescription>{(makeDefault.error ?? remove.error)?.message}</AlertDescription>
        </Alert>
      )}
    </div>
  );
}

function WhatsAppSenderForm({ app }: { app: AppItem }) {
  const qc = useQueryClient();
  const [value, setValue] = useState(app.whatsappSender ?? "");
  const save = useMutation({
    mutationFn: async () =>
      unwrap(await api.apps[":id"]["whatsapp-sender"].$put({ param: { id: app.id }, json: { whatsappSender: value.trim() || null } })),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["apps"] }),
  });
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      <Label htmlFor={`wa-${app.id}`}>WhatsApp sender (Evolution instance or Meta phone number id; empty = global)</Label>
      <div className="flex gap-2">
        <Input id={`wa-${app.id}`} className="max-w-sm" value={value} onChange={(e) => setValue(e.target.value)} />
        <Button type="submit" variant="outline" disabled={save.isPending || value === (app.whatsappSender ?? "")}>
          Save
        </Button>
      </div>
      {save.error && (
        <Alert variant="destructive">
          <AlertDescription>{save.error.message}</AlertDescription>
        </Alert>
      )}
    </form>
  );
}

function KeysTable({ app }: { app: AppItem }) {
  const qc = useQueryClient();
  const revoke = useMutation({
    mutationFn: async (keyId: string) => unwrap(await api.apps[":id"].keys[":keyId"].$delete({ param: { id: app.id, keyId } })),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["apps"] }),
  });
  return (
    <div className="flex flex-col gap-2">
      <h3 className="font-medium">API keys</h3>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Key</TableHead>
            <TableHead>Name</TableHead>
            <TableHead>Scopes</TableHead>
            <TableHead>Channels</TableHead>
            <TableHead>Last used</TableHead>
            <TableHead />
          </TableRow>
        </TableHeader>
        <TableBody>
          {app.keys.map((k) => (
            <TableRow key={k.id}>
              <TableCell className="font-mono">{k.prefix}…</TableCell>
              <TableCell>{k.name}</TableCell>
              <TableCell>
                <div className="flex flex-wrap gap-1">
                  {k.scopes.map((s) => (
                    <Badge key={s} variant="outline">
                      {s}
                    </Badge>
                  ))}
                </div>
              </TableCell>
              <TableCell>{k.allowedChannels?.length ? k.allowedChannels.join(", ") : "all"}</TableCell>
              <TableCell>{k.lastUsedAt ? new Date(k.lastUsedAt).toLocaleString() : "never"}</TableCell>
              <TableCell className="text-right">
                {k.revokedAt ? (
                  <Badge variant="outline">revoked</Badge>
                ) : (
                  <Button variant="ghost" size="sm" onClick={() => revoke.mutate(k.id)}>
                    Revoke
                  </Button>
                )}
              </TableCell>
            </TableRow>
          ))}
          {app.keys.length === 0 && (
            <TableRow>
              <TableCell colSpan={6}>No keys.</TableCell>
            </TableRow>
          )}
        </TableBody>
      </Table>
    </div>
  );
}

function NewKeyDialog({ appId, onClose, onCreated }: { appId: string; onClose: () => void; onCreated: (key: string) => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<KeyScope[]>([...KEY_SCOPES]);
  const [channels, setChannels] = useState<Channel[]>([]);
  const create = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.apps[":id"].keys.$post({
          param: { id: appId },
          json: { name, scopes, allowedChannels: channels.length ? channels : null },
        }),
      ),
    onSuccess: (res) => {
      onCreated(res.key);
      void qc.invalidateQueries({ queryKey: ["apps"] });
      onClose();
    },
  });

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>New API key for {appId}</DialogTitle>
        </DialogHeader>
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            create.mutate();
          }}
        >
          <div className="flex flex-col gap-2">
            <Label htmlFor="key-name">Name</Label>
            <Input id="key-name" placeholder="production" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="flex flex-col gap-2">
            <Label>Scopes</Label>
            <CheckboxList idPrefix="key-scope" options={KEY_SCOPES} value={scopes} onChange={setScopes} />
          </div>
          <div className="flex flex-col gap-2">
            <Label>Channels (none ticked = all)</Label>
            <CheckboxList idPrefix="key-channel" options={CHANNELS} value={channels} onChange={setChannels} />
          </div>
          {create.error && (
            <Alert variant="destructive">
              <AlertDescription>{create.error.message}</AlertDescription>
            </Alert>
          )}
          <DialogFooter>
            <Button type="submit" disabled={create.isPending || !name.trim() || scopes.length === 0}>
              Create key
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function NewSenderDialog({ appId, onClose }: { appId: string; onClose: () => void }) {
  const qc = useQueryClient();
  const options = useQuery({ queryKey: ["sender-options"], queryFn: async () => unwrap(await api["sender-options"].$get()) });
  const [channel, setChannel] = useState<"email" | "sms">("email");
  const [value, setValue] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [replyTo, setReplyTo] = useState("");
  const [isDefault, setIsDefault] = useState(false);
  const create = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.apps[":id"].senders.$post({
          param: { id: appId },
          json:
            channel === "email"
              ? { channel, value, displayName: displayName || null, replyTo: replyTo || null, isDefault }
              : { channel, value, isDefault },
        }),
      ),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["apps"] });
      onClose();
    },
  });
  const smsIds = options.data?.smsSenderIds ?? null;

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Add sender to {appId}</DialogTitle>
        </DialogHeader>
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            create.mutate();
          }}
        >
          <div className="flex flex-col gap-2">
            <Label htmlFor="sender-channel">Channel</Label>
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
          </div>

          {channel === "email" ? (
            <>
              <div className="flex flex-col gap-2">
                <Label htmlFor="sender-address">From address</Label>
                <Input id="sender-address" placeholder="hr@example.com" value={value} onChange={(e) => setValue(e.target.value)} />
                <p className="text-sm text-muted-foreground">
                  Allowed domains: {options.data?.emailDomains.length ? options.data.emailDomains.join(", ") : "none configured"}
                </p>
              </div>
              <div className="flex flex-col gap-2">
                <Label htmlFor="sender-name">Display name (optional)</Label>
                <Input id="sender-name" placeholder="HR" value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
              </div>
              <div className="flex flex-col gap-2">
                <Label htmlFor="sender-reply">Reply-to (optional)</Label>
                <Input id="sender-reply" value={replyTo} onChange={(e) => setReplyTo(e.target.value)} />
              </div>
            </>
          ) : (
            <div className="flex flex-col gap-2">
              <Label htmlFor="sender-id">Sender ID</Label>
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
            </div>
          )}

          <CheckboxList
            idPrefix="sender-default"
            options={["default for this channel"] as const}
            value={isDefault ? ["default for this channel"] : []}
            onChange={(v) => setIsDefault(v.length > 0)}
          />

          {create.error && (
            <Alert variant="destructive">
              <AlertDescription>{create.error.message}</AlertDescription>
            </Alert>
          )}
          <DialogFooter>
            <Button type="submit" disabled={create.isPending || !value.trim()}>
              Add sender
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function NewAppDialog({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (secret: string) => void }) {
  const qc = useQueryClient();
  const [id, setId] = useState("");
  const [name, setName] = useState("");
  const [webhook, setWebhook] = useState("");
  const create = useMutation({
    mutationFn: async () => unwrap(await api.apps.$post({ json: { id, name, statusWebhookUrl: webhook || null } })),
    onSuccess: (res) => {
      onCreated(res.webhookSecret);
      void qc.invalidateQueries({ queryKey: ["apps"] });
      setId("");
      setName("");
      setWebhook("");
      onClose();
    },
  });

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>New app</DialogTitle>
        </DialogHeader>
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            create.mutate();
          }}
        >
          <div className="flex flex-col gap-2">
            <Label htmlFor="app-id">Id (template namespace)</Label>
            <Input id="app-id" placeholder="helpdesk" value={id} onChange={(e) => setId(e.target.value)} />
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="app-name">Name</Label>
            <Input id="app-name" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="app-webhook">Status webhook URL (optional)</Label>
            <Input id="app-webhook" placeholder="https://app.example.com/hooks/relayboss" value={webhook} onChange={(e) => setWebhook(e.target.value)} />
          </div>
          {create.error && (
            <Alert variant="destructive">
              <AlertDescription>{create.error.message}</AlertDescription>
            </Alert>
          )}
          <DialogFooter>
            <Button type="submit" disabled={create.isPending}>
              Create
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
