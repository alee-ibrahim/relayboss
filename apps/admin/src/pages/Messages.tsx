import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { StatusBadge } from "@/components/status-badge";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api, unwrap } from "@/lib/api";

const STATUSES = ["queued", "sending", "delivered", "partial", "failed"] as const;
type Status = (typeof STATUSES)[number];

function fmt(iso: string) {
  return new Date(iso).toLocaleString();
}

export function MessagesPage() {
  const [status, setStatus] = useState<Status | "">("");
  const [search, setSearch] = useState("");
  const [q, setQ] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);

  const list = useQuery({
    queryKey: ["messages", status, q],
    queryFn: async () =>
      unwrap(
        await api.messages.$get({
          query: { ...(status ? { status } : {}), ...(q ? { q } : {}) },
        }),
      ),
    refetchInterval: 15_000,
  });

  return (
    <div className="flex flex-col gap-4">
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          setQ(search.trim());
        }}
      >
        <Input
          className="w-72"
          placeholder="Template, phone, email or idempotency key"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <NativeSelect value={status} onChange={(e) => setStatus(e.target.value as Status | "")}>
          <NativeSelectOption value="">All statuses</NativeSelectOption>
          {STATUSES.map((s) => (
            <NativeSelectOption key={s} value={s}>
              {s}
            </NativeSelectOption>
          ))}
        </NativeSelect>
        <Button type="submit" variant="secondary">
          Search
        </Button>
      </form>

      {list.error && (
        <Alert variant="destructive">
          <AlertDescription>{list.error.message}</AlertDescription>
        </Alert>
      )}

      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Created</TableHead>
            <TableHead>App</TableHead>
            <TableHead>Template</TableHead>
            <TableHead>Recipient</TableHead>
            <TableHead>Channels</TableHead>
            <TableHead>Status</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {list.data?.items.map((m) => (
            <TableRow key={m.id} className="cursor-pointer" onClick={() => setOpenId(m.id)}>
              <TableCell>{fmt(m.created_at)}</TableCell>
              <TableCell>{m.app}</TableCell>
              <TableCell>
                {m.template} ({m.lang})
              </TableCell>
              <TableCell>{[m.to_phone, m.to_email].filter(Boolean).join(", ")}</TableCell>
              <TableCell>
                <div className="flex flex-wrap gap-1">
                  {m.deliveries.map((d) => (
                    <span key={d.id} className="flex items-center gap-1">
                      {d.channel}
                      <StatusBadge status={d.status} />
                    </span>
                  ))}
                </div>
              </TableCell>
              <TableCell>
                <StatusBadge status={m.status} />
              </TableCell>
            </TableRow>
          ))}
          {list.data?.items.length === 0 && (
            <TableRow>
              <TableCell colSpan={6}>No messages.</TableCell>
            </TableRow>
          )}
        </TableBody>
      </Table>

      <MessageDialog id={openId} onClose={() => setOpenId(null)} />
    </div>
  );
}

function MessageDialog({ id, onClose }: { id: string | null; onClose: () => void }) {
  const detail = useQuery({
    queryKey: ["message", id],
    enabled: Boolean(id),
    queryFn: async () => unwrap(await api.messages[":id"].$get({ param: { id: id! } })),
  });
  const m = detail.data;

  return (
    <Dialog open={Boolean(id)} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{m ? `${m.template} (${m.lang})` : "Message"}</DialogTitle>
          <DialogDescription>{m ? `${m.id} · ${fmt(m.created_at)}` : null}</DialogDescription>
        </DialogHeader>
        {m && (
          <div className="flex max-h-[70vh] flex-col gap-4 overflow-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Channel</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Provider</TableHead>
                  <TableHead>Provider id</TableHead>
                  <TableHead>Note</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {m.deliveries.map((d) => (
                  <TableRow key={d.id}>
                    <TableCell>{d.channel}</TableCell>
                    <TableCell>
                      <StatusBadge status={d.status} />
                    </TableCell>
                    <TableCell>{d.provider ?? "-"}</TableCell>
                    <TableCell>{d.provider_message_id ?? "-"}</TableCell>
                    <TableCell>
                      {[d.reason, d.error, d.fallback_for ? "SMS fallback" : null].filter(Boolean).join(" · ") || "-"}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Time</TableHead>
                  <TableHead>Delivery</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Detail</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {m.events.map((e, i) => (
                  <TableRow key={i}>
                    <TableCell>{fmt(e.at)}</TableCell>
                    <TableCell>{m.deliveries.find((d) => d.id === e.delivery_id)?.channel ?? "-"}</TableCell>
                    <TableCell>
                      <StatusBadge status={e.status} />
                    </TableCell>
                    <TableCell>{e.detail ? JSON.stringify(e.detail) : "-"}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            {m.attachments.length > 0 && (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Attachment</TableHead>
                    <TableHead>Type</TableHead>
                    <TableHead>Size</TableHead>
                    <TableHead>SHA-256</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {m.attachments.map((a) => (
                    <TableRow key={a.id}>
                      <TableCell>{a.filename}</TableCell>
                      <TableCell>{a.contentType}</TableCell>
                      <TableCell>{a.size}</TableCell>
                      <TableCell className="font-mono">{a.sha256.slice(0, 16)}…</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
