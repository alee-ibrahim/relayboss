import { useQuery } from "@tanstack/react-query";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api, unwrap } from "@/lib/api";
import { fmtRelative, fmtTime } from "@/lib/format";

const STATE_VARIANT: Record<string, "default" | "secondary" | "destructive"> = {
  open: "default",
  connecting: "secondary",
  close: "destructive",
};

export function WhatsAppPage() {
  const status = useQuery({
    queryKey: ["whatsapp-status"],
    queryFn: async () => unwrap(await api.whatsapp.status.$get()),
    refetchInterval: 30_000,
  });
  const s = status.data;
  const down = s?.instances.filter((i) => i.down_since) ?? [];

  return (
    <div className="flex max-w-3xl flex-col gap-4">
      <Card>
        <CardHeader>
          <CardTitle>WhatsApp connection</CardTitle>
          <CardDescription>Provider: {s?.provider ?? "…"}</CardDescription>
          <CardAction>
            <Button variant="outline" size="sm" onClick={() => void status.refetch()}>
              Refresh
            </Button>
          </CardAction>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {status.error && (
            <Alert variant="destructive">
              <AlertDescription>{status.error.message}</AlertDescription>
            </Alert>
          )}
          {down.map((i) => (
            <Alert key={i.instance} variant="destructive">
              <AlertTitle>
                {i.instance} disconnected since {fmtTime(i.down_since)}
              </AlertTitle>
              <AlertDescription>
                {i.reason ? `Reason: ${i.reason}. ` : ""}Auto-routed messages go by SMS until it reconnects.
              </AlertDescription>
            </Alert>
          ))}
          {s && (
            <>
              <div>
                <Badge variant={s.connected ? "default" : "destructive"}>{s.connected ? "connected" : "not connected"}</Badge>{" "}
                <span className="text-muted-foreground">{s.state}</span>
              </div>
              <Table>
                <TableBody>
                  {Object.entries(s.detail).map(([k, v]) => (
                    <TableRow key={k}>
                      <TableCell>{k}</TableCell>
                      <TableCell className="whitespace-normal break-all">{typeof v === "string" ? v : JSON.stringify(v)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </>
          )}
        </CardContent>
      </Card>

      {s && s.instances.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>Instances</CardTitle>
            <CardDescription>Recorded from Evolution connection webhooks and a check every 5 minutes.</CardDescription>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Instance</TableHead>
                  <TableHead>State</TableHead>
                  <TableHead>Reason</TableHead>
                  <TableHead>Since</TableHead>
                  <TableHead>Last checked</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {s.instances.map((i) => (
                  <TableRow key={i.instance}>
                    <TableCell className="font-medium">{i.instance}</TableCell>
                    <TableCell>
                      <Badge variant={STATE_VARIANT[i.state] ?? "secondary"}>{i.state}</Badge>
                    </TableCell>
                    <TableCell>{i.reason ?? "-"}</TableCell>
                    <TableCell title={fmtTime(i.down_since ?? i.since)}>{fmtRelative(i.down_since ?? i.since)}</TableCell>
                    <TableCell title={fmtTime(i.checked_at)}>
                      {fmtRelative(i.checked_at)} <span className="text-muted-foreground">({i.source})</span>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
