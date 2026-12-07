import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api, unwrap } from "@/lib/api";

export function AppsPage() {
  const qc = useQueryClient();
  const list = useQuery({ queryKey: ["apps"], queryFn: async () => unwrap(await api.apps.$get()) });
  const [creating, setCreating] = useState(false);
  const [secret, setSecret] = useState<{ title: string; value: string } | null>(null);

  const createKey = useMutation({
    mutationFn: async (appId: string) =>
      unwrap(await api.apps[":id"].keys.$post({ param: { id: appId }, json: { name: `key ${new Date().toISOString().slice(0, 10)}` } })),
    onSuccess: (res) => {
      setSecret({ title: "New API key", value: res.key });
      void qc.invalidateQueries({ queryKey: ["apps"] });
    },
  });
  const revoke = useMutation({
    mutationFn: async (v: { appId: string; keyId: string }) =>
      unwrap(await api.apps[":id"].keys[":keyId"].$delete({ param: { id: v.appId, keyId: v.keyId } })),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["apps"] }),
  });

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between">
        <p className="text-muted-foreground">Apps call the API with their own keys. Templates are namespaced by app id.</p>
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
            <CardAction>
              <Button variant="outline" size="sm" onClick={() => createKey.mutate(a.id)}>
                New key
              </Button>
            </CardAction>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Key</TableHead>
                  <TableHead>Name</TableHead>
                  <TableHead>Created</TableHead>
                  <TableHead>Last used</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {a.keys.map((k) => (
                  <TableRow key={k.id}>
                    <TableCell className="font-mono">{k.prefix}…</TableCell>
                    <TableCell>{k.name}</TableCell>
                    <TableCell>{new Date(k.createdAt).toLocaleString()}</TableCell>
                    <TableCell>{k.lastUsedAt ? new Date(k.lastUsedAt).toLocaleString() : "never"}</TableCell>
                    <TableCell className="text-right">
                      {k.revokedAt ? (
                        <Badge variant="outline">revoked</Badge>
                      ) : (
                        <Button variant="ghost" size="sm" onClick={() => revoke.mutate({ appId: a.id, keyId: k.id })}>
                          Revoke
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
                {a.keys.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={5}>No keys.</TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      ))}

      <NewAppDialog
        open={creating}
        onClose={() => setCreating(false)}
        onCreated={(webhookSecret) => setSecret({ title: "Webhook signing secret", value: webhookSecret })}
      />
    </div>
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
