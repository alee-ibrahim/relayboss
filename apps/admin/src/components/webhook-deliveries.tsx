import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api, unwrap } from "@/lib/api";
import { fmtRelative, fmtTime } from "@/lib/format";
import { stickyCol } from "@/lib/responsive";

const STATUS_VARIANT = { delivered: "secondary", retrying: "outline", failed: "destructive" } as const;

/** Latest status webhook deliveries of an app, and whether its webhook is failing. */
export function WebhookDeliveries({ appId }: { appId: string }) {
  const log = useQuery({
    queryKey: ["apps", appId, "webhook-deliveries"],
    queryFn: async () => unwrap(await api.apps[":id"]["webhook-deliveries"].$get({ param: { id: appId } })),
  });
  const data = log.data;
  return (
    <div className="flex flex-col gap-2">
      <h3 className="font-medium">Webhook deliveries</h3>
      {log.error && (
        <Alert variant="destructive">
          <AlertDescription>{log.error.message}</AlertDescription>
        </Alert>
      )}
      {data?.failingSince && (
        <Alert variant="destructive">
          <AlertDescription>
            Failing since {fmtTime(data.failingSince)}
            {data.lastSuccessAt ? ` · last success ${fmtRelative(data.lastSuccessAt)}` : ""}
            {data.alertedAt ? " · operators alerted" : ""}
          </AlertDescription>
        </Alert>
      )}
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className={stickyCol}>Event</TableHead>
            <TableHead>Status</TableHead>
            <TableHead>Attempts</TableHead>
            <TableHead>Last error</TableHead>
            <TableHead>Updated</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {data?.items.map((d) => (
            <TableRow key={d.eventId}>
              <TableCell className={stickyCol}>
                <Link className="underline-offset-4 hover:underline" to={`/messages/${d.messageId}`}>
                  {d.eventType}
                </Link>
              </TableCell>
              <TableCell>
                <Badge variant={STATUS_VARIANT[d.status]}>{d.status}</Badge>
              </TableCell>
              <TableCell>{d.attempts}</TableCell>
              <TableCell className="max-w-64 truncate" title={d.lastError ?? undefined}>
                {d.lastError ?? "-"}
              </TableCell>
              <TableCell title={fmtTime(d.updatedAt)}>{fmtRelative(d.updatedAt)}</TableCell>
            </TableRow>
          ))}
          {data && data.items.length === 0 && (
            <TableRow>
              <TableCell colSpan={5}>No webhook deliveries yet.</TableCell>
            </TableRow>
          )}
          {log.isPending && (
            <TableRow>
              <TableCell colSpan={5}>Loading…</TableCell>
            </TableRow>
          )}
        </TableBody>
      </Table>
    </div>
  );
}
