import { useQuery } from "@tanstack/react-query";
import { ArrowRightIcon, SendIcon } from "lucide-react";
import { Link } from "react-router";
import { Truncated } from "@/components/cells";
import { PageHeader } from "@/components/page-header";
import { CHANNEL_LABEL, ChannelIcon, TONE } from "@/components/status-badge";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api, unwrap } from "@/lib/api";
import { stickyCol } from "@/lib/responsive";

/** Every app's email addresses, SMS sender IDs and WhatsApp senders in one place (edited per app). */
export function SendersPage() {
  const apps = useQuery({ queryKey: ["apps"], queryFn: async () => unwrap(await api.apps.$get()) });
  const options = useQuery({ queryKey: ["sender-options"], queryFn: async () => unwrap(await api["sender-options"].$get()) });

  const rows = (apps.data?.items ?? []).flatMap((a) => [
    ...a.senders.map((s) => ({
      key: s.id,
      app: a,
      channel: s.channel as string,
      value: s.value,
      displayName: s.displayName,
      replyTo: s.replyTo,
      isDefault: s.isDefault,
    })),
    ...(a.whatsappSender
      ? [{ key: `wa-${a.id}`, app: a, channel: "whatsapp", value: a.whatsappSender, displayName: null, replyTo: null, isDefault: true }]
      : []),
  ]);
  const error = apps.error ?? options.error;

  return (
    <>
      <PageHeader
        title="Senders"
        description="Who messages come from: email addresses, SMS sender IDs and WhatsApp numbers, per app."
        actions={
          <Button size="sm" nativeButton={false} render={<Link to="/apps" />}>
            Manage in Apps & keys
            <ArrowRightIcon />
          </Button>
        }
      />

      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error.message}</AlertDescription>
        </Alert>
      )}

      <Card className="gap-0 py-0">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className={`pl-4 ${stickyCol}`}>Sender</TableHead>
              <TableHead>Channel</TableHead>
              <TableHead>App</TableHead>
              <TableHead>Display name</TableHead>
              <TableHead className="pr-4">Reply-to</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {apps.isPending &&
              Array.from({ length: 4 }, (_, i) => (
                <TableRow key={i}>
                  <TableCell colSpan={5} className="px-4">
                    <Skeleton className="h-5 w-full" />
                  </TableCell>
                </TableRow>
              ))}
            {rows.map((r) => (
              <TableRow key={r.key}>
                <TableCell className={`max-w-80 pl-4 ${stickyCol}`}>
                  <div className="flex items-center gap-2">
                    <span className="min-w-0 font-mono text-xs">
                      <Truncated text={r.value} />
                    </span>
                    {r.isDefault && <Badge variant="secondary">default</Badge>}
                  </div>
                </TableCell>
                <TableCell>
                  <span className="inline-flex items-center gap-1.5">
                    <ChannelIcon channel={r.channel} />
                    {CHANNEL_LABEL[r.channel] ?? r.channel}
                  </span>
                </TableCell>
                <TableCell>
                  <Link to="/apps" className="hover:underline">
                    {r.app.name}
                  </Link>
                </TableCell>
                <TableCell className="text-muted-foreground">{r.displayName ?? "-"}</TableCell>
                <TableCell className="pr-4 text-muted-foreground">{r.replyTo ?? "-"}</TableCell>
              </TableRow>
            ))}
            {apps.data && rows.length === 0 && (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={5}>
                  <Empty className="border-0 py-10">
                    <EmptyHeader>
                      <EmptyMedia variant="icon">
                        <SendIcon />
                      </EmptyMedia>
                      <EmptyTitle>No app senders</EmptyTitle>
                      <EmptyDescription>Every app sends with the global EMAIL_FROM, MSGOWL_SENDER_ID and WhatsApp instance.</EmptyDescription>
                    </EmptyHeader>
                  </Empty>
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </Card>

      <div className="grid gap-4 md:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Email domains</CardTitle>
            <CardDescription>Addresses on these domains can be added as email senders.</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-wrap gap-2">
            {options.data?.emailDomains.map((d) => (
              <Badge key={d} variant="outline" className="font-mono">
                {d}
              </Badge>
            ))}
            {options.data?.emailDomains.length === 0 && <span className="text-muted-foreground">Any domain.</span>}
            {options.isPending && <Skeleton className="h-5 w-32" />}
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>SMS sender IDs</CardTitle>
            <CardDescription>Sender IDs registered with the SMS provider.</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-wrap gap-2">
            {options.data?.smsSenderIds?.map((s) => (
              <Badge key={s.name} variant="secondary" className={s.status === "approved" ? TONE.success : TONE.warning}>
                {s.name} · {s.status}
              </Badge>
            ))}
            {options.data?.smsSenderIdsError && <span className="text-destructive">{options.data.smsSenderIdsError}</span>}
            {options.isPending && <Skeleton className="h-5 w-32" />}
          </CardContent>
        </Card>
      </div>
    </>
  );
}
