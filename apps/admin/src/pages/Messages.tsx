import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { CHANNEL_LABEL, ChannelStatus, StatusBadge } from "@/components/status-badge";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api, unwrap, type MessageItem } from "@/lib/api";
import { fmtRelative, fmtTime, localDayIso } from "@/lib/format";

const CHANNELS = ["whatsapp", "sms", "email"] as const;
const STATUSES = ["queued", "sending", "delivered", "partial", "failed"] as const;
const DELIVERY_STATUSES = ["queued", "sent", "delivered", "read", "failed", "fallback", "skipped", "cancelled"] as const;
const PAGE_SIZE = 50;

type Channel = (typeof CHANNELS)[number];
type Status = (typeof STATUSES)[number];
type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

const FILTER_KEYS = ["app", "channel", "status", "delivery_status", "template", "from", "to", "q"] as const;
type FilterKey = (typeof FILTER_KEYS)[number];

function senderOf(m: MessageItem): string {
  const s = m.senders;
  return [s.email?.address, s.sms, s.whatsapp].filter(Boolean).join(", ") || "default";
}

/** Every message sent, newest first: filters live in the URL, pages are cursor-based. */
export function MessagesPage() {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const f = Object.fromEntries(FILTER_KEYS.map((k) => [k, params.get(k) ?? ""])) as Record<FilterKey, string>;
  const [search, setSearch] = useState(f.q);
  // Cursors of the pages before the current one, and the current page's cursor.
  const [stack, setStack] = useState<string[]>([]);
  const [cursor, setCursor] = useState<string | undefined>(undefined);

  const setFilter = (key: FilterKey, value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    if (key === "app") next.delete("template");
    setParams(next, { replace: true });
    setStack([]);
    setCursor(undefined);
  };

  const apps = useQuery({ queryKey: ["apps"], queryFn: async () => unwrap(await api.apps.$get()) });
  const templates = useQuery({ queryKey: ["templates"], queryFn: async () => unwrap(await api.templates.$get()) });

  const list = useQuery({
    queryKey: ["messages", f, cursor],
    placeholderData: keepPreviousData,
    refetchInterval: cursor ? false : 15_000,
    queryFn: async () =>
      unwrap(
        await api.messages.$get({
          query: {
            limit: String(PAGE_SIZE),
            ...(f.app ? { app: f.app } : {}),
            ...(f.channel ? { channel: f.channel as Channel } : {}),
            ...(f.status ? { status: f.status as Status } : {}),
            ...(f.delivery_status ? { delivery_status: f.delivery_status as DeliveryStatus } : {}),
            ...(f.template ? { template: f.template } : {}),
            ...(f.from ? { from: localDayIso(f.from) } : {}),
            ...(f.to ? { to: localDayIso(f.to, 1) } : {}),
            ...(f.q ? { q: f.q } : {}),
            ...(cursor ? { cursor } : {}),
          },
        }),
      ),
  });

  const templateOptions = (templates.data?.items ?? []).filter((t) => !f.app || t.appId === f.app);
  const filtered = FILTER_KEYS.some((k) => f[k]);

  return (
    <div className="flex flex-col gap-4">
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          setFilter("q", search.trim());
        }}
      >
        <div className="flex flex-col gap-1">
          <Label htmlFor="q">Search</Label>
          <Input
            id="q"
            className="w-72"
            placeholder="Message id, phone, email or idempotency key"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor="app">App</Label>
          <NativeSelect id="app" value={f.app} onChange={(e) => setFilter("app", e.target.value)}>
            <NativeSelectOption value="">All apps</NativeSelectOption>
            {apps.data?.items.map((a) => (
              <NativeSelectOption key={a.id} value={a.id}>
                {a.name}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor="template">Template</Label>
          <NativeSelect id="template" value={f.template} onChange={(e) => setFilter("template", e.target.value)}>
            <NativeSelectOption value="">All templates</NativeSelectOption>
            {templateOptions.map((t) => (
              <NativeSelectOption key={t.id} value={t.key}>
                {t.key}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor="channel">Channel</Label>
          <NativeSelect id="channel" value={f.channel} onChange={(e) => setFilter("channel", e.target.value)}>
            <NativeSelectOption value="">All channels</NativeSelectOption>
            {CHANNELS.map((c) => (
              <NativeSelectOption key={c} value={c}>
                {CHANNEL_LABEL[c]}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor="delivery_status">Delivery</Label>
          <NativeSelect
            id="delivery_status"
            value={f.delivery_status}
            onChange={(e) => setFilter("delivery_status", e.target.value)}
          >
            <NativeSelectOption value="">Any delivery state</NativeSelectOption>
            {DELIVERY_STATUSES.map((s) => (
              <NativeSelectOption key={s} value={s}>
                {s}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor="status">Message</Label>
          <NativeSelect id="status" value={f.status} onChange={(e) => setFilter("status", e.target.value)}>
            <NativeSelectOption value="">Any status</NativeSelectOption>
            {STATUSES.map((s) => (
              <NativeSelectOption key={s} value={s}>
                {s}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor="from">From</Label>
          <Input id="from" type="date" value={f.from} onChange={(e) => setFilter("from", e.target.value)} />
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor="to">To</Label>
          <Input id="to" type="date" value={f.to} onChange={(e) => setFilter("to", e.target.value)} />
        </div>
        <Button type="submit" variant="secondary">
          Search
        </Button>
        {filtered && (
          <Button
            type="button"
            variant="ghost"
            onClick={() => {
              setSearch("");
              setParams(new URLSearchParams(), { replace: true });
              setStack([]);
              setCursor(undefined);
            }}
          >
            Clear
          </Button>
        )}
      </form>

      {list.error && (
        <Alert variant="destructive">
          <AlertDescription>{list.error.message}</AlertDescription>
        </Alert>
      )}

      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Sent</TableHead>
            <TableHead>To</TableHead>
            <TableHead>Template</TableHead>
            <TableHead>App</TableHead>
            <TableHead>Channels</TableHead>
            <TableHead>From</TableHead>
            <TableHead>Status</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {list.isPending &&
            Array.from({ length: 8 }, (_, i) => (
              <TableRow key={i}>
                <TableCell colSpan={7}>
                  <Skeleton className="h-5 w-full" />
                </TableCell>
              </TableRow>
            ))}
          {list.data?.items.map((m) => (
            <TableRow key={m.id} className="cursor-pointer" onClick={() => navigate(`/messages/${m.id}`)}>
              <TableCell title={fmtTime(m.created_at)}>
                <Link to={`/messages/${m.id}`} onClick={(e) => e.stopPropagation()}>
                  {fmtRelative(m.created_at)}
                </Link>
              </TableCell>
              <TableCell>{[m.to_email, m.to_phone].filter(Boolean).join(", ")}</TableCell>
              <TableCell>
                {m.template} <span className="text-muted-foreground">({m.lang})</span>
              </TableCell>
              <TableCell>{m.app}</TableCell>
              <TableCell>
                <div className="flex flex-wrap gap-2">
                  {m.channels.map((c) => (
                    <ChannelStatus key={c.delivery_id} channel={c.channel} status={c.status} />
                  ))}
                </div>
              </TableCell>
              <TableCell className="text-muted-foreground">{senderOf(m)}</TableCell>
              <TableCell>
                <StatusBadge status={m.status} />
              </TableCell>
            </TableRow>
          ))}
          {list.data?.items.length === 0 && (
            <TableRow>
              <TableCell colSpan={7} className="text-muted-foreground">
                No messages{filtered ? " match these filters" : " yet"}.
              </TableCell>
            </TableRow>
          )}
        </TableBody>
      </Table>

      <div className="flex items-center justify-end gap-2">
        <span className="text-sm text-muted-foreground">Page {stack.length + 1}</span>
        <Button
          variant="outline"
          size="sm"
          disabled={stack.length === 0 && !cursor}
          onClick={() => {
            const prev = [...stack];
            const c = prev.pop();
            setStack(prev);
            setCursor(c || undefined);
          }}
        >
          Previous
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={!list.data?.next_cursor || list.isPlaceholderData}
          onClick={() => {
            setStack([...stack, cursor ?? ""]);
            setCursor(list.data?.next_cursor ?? undefined);
          }}
        >
          Next
        </Button>
      </div>
    </div>
  );
}
