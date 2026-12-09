import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRightIcon, PlusIcon } from "lucide-react";
import { useState } from "react";
import { Link, useNavigate } from "react-router";
import { PageHeader } from "@/components/page-header";
import { ResponsiveDialog, ResponsiveDialogFooter } from "@/components/responsive-dialog";
import { SecretDialog, type OneTimeSecret } from "@/components/secret-dialog";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Empty, EmptyContent, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api, unwrap, type AppItem } from "@/lib/api";

const activeKeys = (a: AppItem) => a.keys.filter((k) => !k.revokedAt).length;

export function AppStatusBadge({ app }: { app: Pick<AppItem, "disabled"> }) {
  return app.disabled ? <Badge variant="destructive">Disabled</Badge> : <Badge variant="secondary">Enabled</Badge>;
}

export function AppsPage() {
  const list = useQuery({ queryKey: ["apps"], queryFn: async () => unwrap(await api.apps.$get()) });
  const navigate = useNavigate();
  const [creating, setCreating] = useState(false);
  const [secret, setSecret] = useState<(OneTimeSecret & { appId: string }) | null>(null);
  const items = list.data?.items;

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="Apps & keys"
        description="Apps that send through RelayBoss."
        actions={
          <Button onClick={() => setCreating(true)}>
            <PlusIcon />
            New app
          </Button>
        }
      />

      {list.error && (
        <Alert variant="destructive">
          <AlertDescription>{list.error.message}</AlertDescription>
        </Alert>
      )}

      {items?.length === 0 && (
        <Empty className="border">
          <EmptyHeader>
            <EmptyTitle>No apps yet</EmptyTitle>
          </EmptyHeader>
          <EmptyContent>
            <Button onClick={() => setCreating(true)}>
              <PlusIcon />
              New app
            </Button>
          </EmptyContent>
        </Empty>
      )}

      {/* Phones and tablets: one card per app. */}
      <div className="flex flex-col gap-3 lg:hidden">
        {list.isPending && [0, 1, 2].map((i) => <Skeleton key={i} className="h-20 w-full" />)}
        {items?.map((a) => (
          <Link key={a.id} to={`/apps/${encodeURIComponent(a.id)}`}>
            <Card className="flex-row items-center gap-3 px-4 py-3">
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <div className="flex items-center gap-2">
                  <span className="truncate font-medium">{a.name}</span>
                  <AppStatusBadge app={a} />
                </div>
                <span className="truncate font-mono text-xs text-muted-foreground">{a.id}</span>
                <span className="text-xs text-muted-foreground">
                  {activeKeys(a)} keys · {a.senders.length} senders · {a.statusWebhookUrl ? "webhook" : "no webhook"}
                </span>
              </div>
              <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />
            </Card>
          </Link>
        ))}
      </div>

      {/* Desktop: a table. */}
      {items?.length !== 0 && (
        <Card className="hidden gap-0 py-0 lg:flex">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="pl-4">App</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Keys</TableHead>
                <TableHead>Senders</TableHead>
                <TableHead>Webhook</TableHead>
                <TableHead>Rate limit</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {list.isPending &&
                [0, 1, 2].map((i) => (
                  <TableRow key={i}>
                    <TableCell colSpan={7} className="pl-4">
                      <Skeleton className="h-5 w-full" />
                    </TableCell>
                  </TableRow>
                ))}
              {items?.map((a) => (
                <TableRow key={a.id} className="cursor-pointer" onClick={() => navigate(`/apps/${encodeURIComponent(a.id)}`)}>
                  <TableCell className="pl-4">
                    <Link to={`/apps/${encodeURIComponent(a.id)}`} className="font-medium underline-offset-4 hover:underline">
                      {a.name}
                    </Link>
                    <div className="font-mono text-xs text-muted-foreground">{a.id}</div>
                  </TableCell>
                  <TableCell>
                    <AppStatusBadge app={a} />
                  </TableCell>
                  <TableCell className="tabular-nums">{activeKeys(a)}</TableCell>
                  <TableCell className="tabular-nums">{a.senders.length}</TableCell>
                  <TableCell className="max-w-72 truncate text-muted-foreground">{a.statusWebhookUrl ?? "None"}</TableCell>
                  <TableCell className="tabular-nums">{a.rateLimitPerMinute}/min</TableCell>
                  <TableCell className="pr-4 text-right">
                    <ChevronRightIcon className="ml-auto size-4 text-muted-foreground" />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}

      <NewAppDialog
        open={creating}
        onClose={() => setCreating(false)}
        onCreated={(appId, webhookSecret) => setSecret({ appId, title: "Webhook signing secret", noun: "secret", value: webhookSecret })}
      />
      <SecretDialog
        secret={secret}
        onDone={() => {
          const id = secret?.appId;
          setSecret(null);
          if (id) navigate(`/apps/${encodeURIComponent(id)}`);
        }}
      />
    </div>
  );
}

function NewAppDialog({
  open,
  onClose,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: (appId: string, secret: string) => void;
}) {
  const qc = useQueryClient();
  const [id, setId] = useState("");
  const [name, setName] = useState("");
  const [webhook, setWebhook] = useState("");
  const create = useMutation({
    mutationFn: async () => unwrap(await api.apps.$post({ json: { id, name, statusWebhookUrl: webhook.trim() || null } })),
    onSuccess: (res) => {
      void qc.invalidateQueries({ queryKey: ["apps"] });
      setId("");
      setName("");
      setWebhook("");
      onClose();
      onCreated(res.id, res.webhookSecret);
    },
  });

  return (
    <ResponsiveDialog open={open} onClose={onClose} title="New app">
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          create.mutate();
        }}
      >
        <div className="flex flex-col gap-2">
          <Label htmlFor="app-id">Id *</Label>
          <Input id="app-id" placeholder="helpdesk" value={id} onChange={(e) => setId(e.target.value)} />
        </div>
        <div className="flex flex-col gap-2">
          <Label htmlFor="app-name">Name *</Label>
          <Input id="app-name" value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        <div className="flex flex-col gap-2">
          <Label htmlFor="app-webhook">Status webhook URL</Label>
          <Input
            id="app-webhook"
            type="url"
            placeholder="https://app.example.com/hooks/relayboss"
            value={webhook}
            onChange={(e) => setWebhook(e.target.value)}
          />
        </div>
        {create.error && (
          <Alert variant="destructive">
            <AlertDescription>{create.error.message}</AlertDescription>
          </Alert>
        )}
        <ResponsiveDialogFooter>
          <Button type="submit" disabled={create.isPending || !id.trim() || !name.trim()}>
            Create
          </Button>
        </ResponsiveDialogFooter>
      </form>
    </ResponsiveDialog>
  );
}
