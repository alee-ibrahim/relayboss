import { AtSignIcon, InboxIcon, PhoneIcon, UserRoundIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Link, useNavigate } from "react-router";
import { RelativeTime, Truncated } from "@/components/cells";
import { ChannelStatus, StatusBadge } from "@/components/status-badge";
import { Badge } from "@/components/ui/badge";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { MessageItem } from "@/lib/api";
import { fmtRelative, fmtTime } from "@/lib/format";

/** What the message is about: its email subject, else the start of its text. */
export function messageTitle(m: { subject: string | null }): string {
  return m.subject || "(redacted)";
}

function senderOf(m: MessageItem): string {
  const s = m.senders;
  return [s.email?.address, s.sms, s.whatsapp].filter(Boolean).join(", ") || "default";
}

/**
 * The recipient's contact name when there is one, else the address (or the Entra object id of a message sent to a
 * person with to.user); the rest goes on the second line.
 */
export function recipientLines(m: Pick<MessageItem, "to_email" | "to_phone" | "to_user" | "contact">): { main: string; other: string | null } {
  const addresses = [m.to_email, m.to_phone].filter((v): v is string => Boolean(v));
  if (m.contact?.name) return { main: m.contact.name, other: addresses.join(" · ") || null };
  if (!addresses.length && m.to_user) return { main: m.to_user, other: null };
  return { main: addresses[0] ?? "-", other: addresses[1] ?? null };
}

/** Marks a message an app addressed to a person (to.user); the Entra object id is in the tooltip. */
export function ToUserBadge({ user }: { user: string | null }) {
  if (!user) return null;
  return (
    <Badge variant="outline" className="shrink-0 font-mono text-[0.6875rem]" title={`Sent to a person (to.user): ${user}`}>
      to.user
    </Badge>
  );
}

function Recipient({ m }: { m: MessageItem }) {
  const { main, other } = recipientLines(m);
  const Icon = m.contact?.name || m.to_user ? UserRoundIcon : m.to_email ? AtSignIcon : PhoneIcon;
  return (
    <div className="flex min-w-0 items-center gap-2.5">
      <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted">
        <Icon aria-hidden className="size-4 text-muted-foreground" />
      </span>
      <div className="min-w-0">
        <Truncated text={main} className={`font-medium ${main === m.to_user ? "font-mono text-xs" : ""}`} />
        {(other || m.to_user) && (
          <div className="flex min-w-0 items-center gap-1.5">
            <ToUserBadge user={m.to_user} />
            {other && <Truncated text={other} className="min-w-0 text-xs text-muted-foreground" />}
          </div>
        )}
      </div>
    </div>
  );
}

export function MessagesEmpty({ filtered, action }: { filtered: boolean; action?: ReactNode }) {
  return (
    <Empty className="border-0 py-12">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <InboxIcon />
        </EmptyMedia>
        <EmptyTitle>{filtered ? "No matching messages" : "No messages yet"}</EmptyTitle>
        <EmptyDescription>
          {filtered ? "Try a different search, or clear some filters." : "Messages show up here as soon as an app sends one through the API."}
        </EmptyDescription>
      </EmptyHeader>
      {action}
    </Empty>
  );
}

/** Desktop message table: recipient, subject + app, per-channel status, overall status, sender, time. */
export function MessageTable({
  items,
  loading,
  rows = 8,
  empty,
  showSender = true,
}: {
  items: MessageItem[] | undefined;
  loading: boolean;
  rows?: number;
  empty: ReactNode;
  showSender?: boolean;
}) {
  const navigate = useNavigate();
  return (
    <Table className="table-fixed">
      <TableHeader>
        <TableRow className="hover:bg-transparent">
          <TableHead className="w-[28%] pl-4">Recipient</TableHead>
          <TableHead className="w-[23%]">Message</TableHead>
          <TableHead className="w-[19%]">Channels</TableHead>
          <TableHead className="w-[10%]">Status</TableHead>
          {showSender && <TableHead className="hidden w-[12%] xl:table-cell">Sender</TableHead>}
          <TableHead className="w-[12%] pr-4 text-right">Sent</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {loading &&
          Array.from({ length: rows }, (_, i) => (
            <TableRow key={i}>
              <TableCell className="pl-4">
                <div className="flex items-center gap-2.5">
                  <Skeleton className="size-8 rounded-md" />
                  <Skeleton className="h-4 w-40" />
                </div>
              </TableCell>
              <TableCell>
                <Skeleton className="h-4 w-32" />
              </TableCell>
              <TableCell>
                <Skeleton className="h-5 w-28" />
              </TableCell>
              <TableCell>
                <Skeleton className="h-5 w-16" />
              </TableCell>
              {showSender && (
                <TableCell className="hidden xl:table-cell">
                  <Skeleton className="h-4 w-20" />
                </TableCell>
              )}
              <TableCell className="pr-4">
                <Skeleton className="ml-auto h-4 w-16" />
              </TableCell>
            </TableRow>
          ))}
        {items?.map((m) => (
          <TableRow key={m.id} className="cursor-pointer" onClick={() => navigate(`/messages/${m.id}`)}>
            <TableCell className="pl-4">
              <Recipient m={m} />
            </TableCell>
            <TableCell>
              <div className="flex min-w-0 items-center gap-1.5">
                <Link
                  to={`/messages/${m.id}`}
                  onClick={(e) => e.stopPropagation()}
                  dir="auto"
                  className="min-w-0 truncate hover:underline"
                  title={messageTitle(m)}
                >
                  {messageTitle(m)}
                </Link>
              </div>
              <span className="block truncate text-xs text-muted-foreground">{m.app}</span>
            </TableCell>
            <TableCell>
              <div className="flex flex-wrap gap-x-2 gap-y-1">
                {m.channels.map((c) => (
                  <ChannelStatus key={c.delivery_id} channel={c.channel} status={c.status} />
                ))}
              </div>
            </TableCell>
            <TableCell>
              <StatusBadge status={m.status} />
            </TableCell>
            {showSender && (
              <TableCell className="hidden text-muted-foreground xl:table-cell">
                <Truncated text={senderOf(m)} />
              </TableCell>
            )}
            <TableCell className="pr-4 text-right text-muted-foreground tabular-nums">
              <RelativeTime iso={m.created_at} />
            </TableCell>
          </TableRow>
        ))}
        {items?.length === 0 && (
          <TableRow className="hover:bg-transparent">
            <TableCell colSpan={showSender ? 6 : 5}>{empty}</TableCell>
          </TableRow>
        )}
      </TableBody>
    </Table>
  );
}

/** Phones and portrait tablets: one card per message. */
export function MessageCards({ items, loading, empty }: { items: MessageItem[] | undefined; loading: boolean; empty: ReactNode }) {
  return (
    <div className="flex flex-col gap-2">
      {loading && Array.from({ length: 6 }, (_, i) => <Skeleton key={i} className="h-24 w-full rounded-xl" />)}
      {items?.map((m) => (
        <Link key={m.id} to={`/messages/${m.id}`} className="rounded-xl focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none">
          <Card size="sm" className="active:bg-muted/50">
            <CardHeader>
              <CardTitle className={`truncate ${!m.contact?.name && !m.to_email && !m.to_phone ? "font-mono text-xs" : ""}`}>
                {m.contact?.name ?? ([m.to_email, m.to_phone].filter(Boolean).join(", ") || m.to_user || "-")}
              </CardTitle>
              <CardDescription className="truncate" dir="auto">
                {messageTitle(m)}
              </CardDescription>
              <CardAction>
                <StatusBadge status={m.status} />
              </CardAction>
            </CardHeader>
            <CardContent className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <ToUserBadge user={m.to_user} />
                {m.channels.map((c) => (
                  <ChannelStatus key={c.delivery_id} channel={c.channel} status={c.status} />
                ))}
              </div>
              <span className="text-xs text-muted-foreground" title={fmtTime(m.created_at)}>
                {fmtRelative(m.created_at)}
              </span>
            </CardContent>
          </Card>
        </Link>
      ))}
      {items?.length === 0 && <Card>{empty}</Card>}
    </div>
  );
}
