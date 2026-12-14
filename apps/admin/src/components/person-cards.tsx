import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BellIcon, BellOffIcon, ExternalLinkIcon, InboxIcon, MonitorSmartphoneIcon, PencilIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router";
import { RelativeTime } from "@/components/cells";
import { ConfirmDialog, type ConfirmRequest } from "@/components/confirm-dialog";
import { TONE } from "@/components/status-badge";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import { api, unwrap, type InboxItem, type PushDevice } from "@/lib/api";

/** Dhivehi (Thaana) text is shown right to left and about 1.3x larger. */
const THAANA = /\p{Script=Thaana}/u;

function RowsSkeleton({ rows = 2 }: { rows?: number }) {
  return (
    <div className="flex flex-col gap-2">
      {Array.from({ length: rows }, (_, i) => (
        <Skeleton key={i} className="h-12 w-full" />
      ))}
    </div>
  );
}

/** Without an Entra object id there is no person to look up: say how to add one. */
export function NoPersonCard({ onEdit }: { onEdit: () => void }) {
  return (
    <Card size="sm">
      <CardHeader>
        <CardTitle>Push devices and inbox</CardTitle>
      </CardHeader>
      <CardContent>
        <Empty className="border-0 p-2">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <BellOffIcon />
            </EmptyMedia>
            <EmptyTitle>No Entra object id</EmptyTitle>
            <EmptyDescription>Add the person's Entra object id to see their push devices and notification inbox.</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button variant="outline" size="sm" onClick={onEdit}>
              <PencilIcon />
              Add Entra object id
            </Button>
          </EmptyContent>
        </Empty>
      </CardContent>
    </Card>
  );
}

function DeviceRow({ d, onRemove, busy }: { d: PushDevice; onRemove: () => void; busy: boolean }) {
  return (
    <li className="flex items-center justify-between gap-2 py-2 first:pt-0 last:pb-0">
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="truncate text-sm font-medium" title={d.user_agent ?? undefined}>
          {d.label ?? "Unnamed device"}
        </span>
        <span className="truncate text-xs text-muted-foreground" title={`Push service ${d.push_service}, registered by ${d.app}`}>
          {d.push_service || "unknown push service"} · {d.app}
        </span>
        <span className="flex flex-wrap gap-x-2 text-xs text-muted-foreground">
          <span>
            Added <RelativeTime iso={d.created_at} />
          </span>
          <span>
            Seen <RelativeTime iso={d.last_seen_at} />
          </span>
          <span>{d.last_pushed_at ? <>Pushed <RelativeTime iso={d.last_pushed_at} /></> : "Never pushed"}</span>
        </span>
      </div>
      <Button
        variant="ghost"
        size="icon-sm"
        className="shrink-0 text-muted-foreground hover:text-destructive max-lg:size-11"
        aria-label={`Remove ${d.label ?? "this device"}`}
        title="Remove device"
        onClick={onRemove}
        disabled={busy}
      >
        <Trash2Icon />
      </Button>
    </li>
  );
}

/** The person's push devices (browsers and installed web apps), with remove. */
export function PushDevicesCard({ contactId, name }: { contactId: string; name: string }) {
  const qc = useQueryClient();
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const devices = useQuery({
    queryKey: ["contact", contactId, "devices"],
    queryFn: async () => unwrap(await api.contacts[":id"].devices.$get({ param: { id: contactId } })),
  });
  const remove = useMutation({
    mutationFn: async (deviceId: string) => unwrap(await api.contacts[":id"].devices[":deviceId"].$delete({ param: { id: contactId, deviceId } })),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["contact", contactId, "devices"] }),
  });
  const items = devices.data?.items;
  const askRemove = (d: PushDevice) =>
    setConfirm({
      title: `Remove ${d.label ?? "this device"}?`,
      description: `${name} gets no more push notifications on it until the app registers it again. Their inbox is kept.`,
      action: "Remove",
      destructive: true,
      onConfirm: () => remove.mutate(d.id),
    });

  return (
    <Card size="sm">
      <CardHeader>
        <CardTitle>Push devices</CardTitle>
        <CardDescription>Browsers and installed apps that get {name}'s push notifications.</CardDescription>
        {items && items.length > 0 && (
          <CardAction>
            <Badge variant="secondary">{items.length}</Badge>
          </CardAction>
        )}
      </CardHeader>
      <CardContent className="flex flex-col gap-2">
        {(devices.error ?? remove.error) && (
          <Alert variant="destructive">
            <AlertDescription>{(devices.error ?? remove.error)!.message}</AlertDescription>
          </Alert>
        )}
        {devices.isPending ? (
          <RowsSkeleton />
        ) : items?.length === 0 ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <MonitorSmartphoneIcon className="size-4 shrink-0" />
            None yet: they appear when {name} turns on notifications in an app.
          </p>
        ) : (
          <ul className="flex flex-col divide-y">
            {items?.map((d) => (
              <DeviceRow key={d.id} d={d} onRemove={() => askRemove(d)} busy={remove.isPending} />
            ))}
          </ul>
        )}
      </CardContent>
      <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} />
    </Card>
  );
}

function InboxRow({ item }: { item: InboxItem }) {
  const title = item.title ?? "(content removed)";
  const dvTitle = THAANA.test(title);
  const dvText = THAANA.test(item.text ?? "");
  const unread = !item.read_at;
  return (
    <li className="flex gap-2 py-2 first:pt-0 last:pb-0">
      <span
        aria-hidden
        className={`mt-1.5 size-2 shrink-0 rounded-full ${unread ? "bg-sky-500" : "bg-transparent ring-1 ring-muted-foreground/30 ring-inset"}`}
      />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex min-w-0 items-start justify-between gap-2">
          <Link
            to={`/messages/${item.notification}`}
            className={`min-w-0 flex-1 truncate hover:underline ${unread ? "font-medium" : ""} ${dvTitle ? "text-lg leading-7" : "text-sm"} ${item.title ? "" : "text-muted-foreground"}`}
            dir="auto"
            lang={dvTitle ? "dv" : undefined}
            title="Open the notification in the message log"
          >
            {title}
          </Link>
          <span className="flex shrink-0 gap-1">
            {item.approval && (
              <Badge variant="secondary" className={TONE.warning}>
                Approval
              </Badge>
            )}
            {unread && (
              <Badge variant="secondary" className={TONE.info}>
                Unread
              </Badge>
            )}
          </span>
        </div>
        {item.text && (
          <p className={`line-clamp-2 text-muted-foreground ${dvText ? "text-base" : "text-xs"}`} dir="auto" lang={dvText ? "dv" : undefined}>
            {item.text}
          </p>
        )}
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
          <span className="truncate">{item.app_name}</span>
          <code className="truncate">{item.kind}</code>
          <RelativeTime iso={item.created_at} />
          {item.read_at && (
            <span>
              read <RelativeTime iso={item.read_at} />
            </span>
          )}
        </span>
        {item.link && (
          <a
            href={item.link}
            target="_blank"
            rel="noopener noreferrer"
            className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
          >
            <ExternalLinkIcon aria-hidden className="size-3 shrink-0" />
            <span className="truncate">{item.link}</span>
          </a>
        )}
      </div>
    </li>
  );
}

/** The person's notification inbox, newest first, read only. */
export function InboxCard({ contactId, name }: { contactId: string; name: string }) {
  const inbox = useInfiniteQuery({
    queryKey: ["contact", contactId, "inbox"],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) =>
      unwrap(await api.contacts[":id"].inbox.$get({ param: { id: contactId }, query: { limit: "10", ...(pageParam ? { cursor: pageParam } : {}) } })),
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  });
  const items = inbox.data?.pages.flatMap((p) => p.items);
  const unread = inbox.data?.pages[0]?.unread_count ?? 0;

  return (
    <Card size="sm">
      <CardHeader>
        <CardTitle>Inbox</CardTitle>
        <CardDescription>Notifications to {name}, newest first, as their app shows them.</CardDescription>
        {unread > 0 && (
          <CardAction>
            <Badge variant="secondary" className={TONE.info}>
              {unread} unread
            </Badge>
          </CardAction>
        )}
      </CardHeader>
      <CardContent className="flex flex-col gap-2">
        {inbox.error && (
          <Alert variant="destructive">
            <AlertDescription>{inbox.error.message}</AlertDescription>
          </Alert>
        )}
        {inbox.isPending ? (
          <RowsSkeleton rows={3} />
        ) : items?.length === 0 ? (
          <Empty className="border-0 p-2">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <InboxIcon />
              </EmptyMedia>
              <EmptyTitle>Inbox empty</EmptyTitle>
              <EmptyDescription>Notifications apps send to {name} show up here.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <>
            <ul className="flex flex-col divide-y">{items?.map((i) => <InboxRow key={i.id} item={i} />)}</ul>
            {inbox.hasNextPage && (
              <Button variant="outline" size="sm" className="self-center max-lg:min-h-11" disabled={inbox.isFetchingNextPage} onClick={() => void inbox.fetchNextPage()}>
                <BellIcon />
                {inbox.isFetchingNextPage ? "Loading…" : "Older notifications"}
              </Button>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
