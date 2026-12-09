import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { CheckboxList } from "@/components/checkbox-list";
import { ConfirmDialog, type ConfirmRequest } from "@/components/confirm-dialog";
import { SecretDialog, type OneTimeSecret } from "@/components/secret-dialog";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ResponsiveDialog, ResponsiveDialogFooter } from "@/components/responsive-dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api, unwrap } from "@/lib/api";
import { cardHeaderStack, stickyCol } from "@/lib/responsive";
import { PageHeader } from "@/components/page-header";
import { PlusIcon } from "lucide-react";

const ADMIN_SCOPES = ["admin:read", "admin:write"] as const;
type AdminScope = (typeof ADMIN_SCOPES)[number];

/** Admin tokens for AI agents and scripts (admin API and the /mcp endpoint), plus the admin audit log. */
export function AgentsPage() {
  const qc = useQueryClient();
  const tokens = useQuery({ queryKey: ["admin-tokens"], queryFn: async () => unwrap(await api["admin-tokens"].$get()) });
  const auditLog = useQuery({ queryKey: ["audit"], queryFn: async () => unwrap(await api.audit.$get({ query: {} })) });
  const [creating, setCreating] = useState(false);
  const [secret, setSecret] = useState<OneTimeSecret | null>(null);
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const [now] = useState(() => Date.now());
  const revoke = useMutation({
    mutationFn: async (id: string) => unwrap(await api["admin-tokens"][":id"].$delete({ param: { id } })),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["admin-tokens"] }),
  });

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="Agents & audit"
        description={
          <>
            Tokens for AI agents and scripts on the admin API and <code>/mcp</code>, and a log of every admin change.
          </>
        }
        actions={
          <Button onClick={() => setCreating(true)}>
            <PlusIcon />
            New token
          </Button>
        }
      />


      <Card>
        <CardHeader className={cardHeaderStack}>
          <CardTitle>Admin tokens</CardTitle>
          <CardDescription>
            Send as <code>Authorization: Bearer rba_…</code>. admin:read sees messages, apps and senders; admin:write also edits
            senders and opt-outs and can send test messages. Tokens never create API keys, apps or other
            tokens.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {tokens.error && (
            <Alert variant="destructive">
              <AlertDescription>{tokens.error.message}</AlertDescription>
            </Alert>
          )}
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className={stickyCol}>Name</TableHead>
                <TableHead>Token</TableHead>
                <TableHead>Scopes</TableHead>
                <TableHead>Created by</TableHead>
                <TableHead>Expires</TableHead>
                <TableHead>Last used</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {tokens.data?.items.map((t) => {
                const expired = new Date(t.expiresAt).getTime() < now;
                return (
                  <TableRow key={t.id}>
                    <TableCell className={stickyCol}>{t.name}</TableCell>
                    <TableCell className="font-mono">{t.prefix}…</TableCell>
                    <TableCell>
                      <div className="flex flex-wrap gap-1">
                        {t.scopes.map((s) => (
                          <Badge key={s} variant="outline">
                            {s}
                          </Badge>
                        ))}
                      </div>
                    </TableCell>
                    <TableCell>{t.createdByName}</TableCell>
                    <TableCell>{new Date(t.expiresAt).toLocaleDateString()}</TableCell>
                    <TableCell>{t.lastUsedAt ? new Date(t.lastUsedAt).toLocaleString() : "never"}</TableCell>
                    <TableCell className="text-right">
                      {t.revokedAt ? (
                        <Badge variant="outline">revoked</Badge>
                      ) : expired ? (
                        <Badge variant="outline">expired</Badge>
                      ) : (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() =>
                            setConfirm({
                              title: `Revoke ${t.name}?`,
                              description: "The token stops working at once. This cannot be undone.",
                              action: "Revoke",
                              destructive: true,
                              onConfirm: () => revoke.mutate(t.id),
                            })
                          }
                        >
                          Revoke
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
              {tokens.data?.items.length === 0 && (
                <TableRow>
                  <TableCell colSpan={7}>No admin tokens.</TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Audit log</CardTitle>
          <CardDescription>Every admin-token request and every change made by a signed-in admin.</CardDescription>
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className={stickyCol}>When</TableHead>
                <TableHead>Who</TableHead>
                <TableHead>Action</TableHead>
                <TableHead>Status</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {auditLog.data?.items.map((e) => (
                <TableRow key={e.id}>
                  <TableCell className={stickyCol}>{new Date(e.at).toLocaleString()}</TableCell>
                  <TableCell>
                    <Badge variant="outline">{e.actorKind}</Badge> {e.actorName ?? e.actorId}
                  </TableCell>
                  <TableCell className="font-mono">{e.action}</TableCell>
                  <TableCell>{e.status ?? ""}</TableCell>
                </TableRow>
              ))}
              {auditLog.data?.items.length === 0 && (
                <TableRow>
                  <TableCell colSpan={4}>Nothing yet.</TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      {creating && (
        <NewTokenDialog onClose={() => setCreating(false)} onCreated={(value) => setSecret({ title: "New admin token", noun: "token", value })} />
      )}
      <SecretDialog secret={secret} onDone={() => setSecret(null)} />
      <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} />
    </div>
  );
}

function NewTokenDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (token: string) => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<AdminScope[]>(["admin:read"]);
  const [days, setDays] = useState("30");
  const create = useMutation({
    mutationFn: async () =>
      unwrap(await api["admin-tokens"].$post({ json: { name, scopes, expiresInDays: Number.parseInt(days, 10) || 30 } })),
    onSuccess: (res) => {
      onCreated(res.token);
      void qc.invalidateQueries({ queryKey: ["admin-tokens"] });
      onClose();
    },
  });

  return (
    <ResponsiveDialog open onClose={onClose} title="New admin token">
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            create.mutate();
          }}
        >
          <div className="flex flex-col gap-2">
            <Label htmlFor="token-name">Name</Label>
            <Input id="token-name" placeholder="support agent" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="flex flex-col gap-2">
            <Label>Scopes</Label>
            <CheckboxList idPrefix="token-scope" options={ADMIN_SCOPES} value={scopes} onChange={setScopes} />
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="token-days">Expires after (days)</Label>
            <Input id="token-days" type="number" min={1} value={days} onChange={(e) => setDays(e.target.value)} />
          </div>
          {create.error && (
            <Alert variant="destructive">
              <AlertDescription>{create.error.message}</AlertDescription>
            </Alert>
          )}
          <ResponsiveDialogFooter>
            <Button type="submit" disabled={create.isPending || !name.trim() || scopes.length === 0}>
              Create token
            </Button>
          </ResponsiveDialogFooter>
        </form>
    </ResponsiveDialog>
  );
}
