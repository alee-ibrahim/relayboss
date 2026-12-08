import { useQuery } from "@tanstack/react-query";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableRow } from "@/components/ui/table";
import { api, unwrap } from "@/lib/api";

export function WhatsAppPage() {
  const status = useQuery({
    queryKey: ["whatsapp-status"],
    queryFn: async () => unwrap(await api.whatsapp.status.$get()),
    refetchInterval: 30_000,
  });
  const s = status.data;

  return (
    <Card className="max-w-2xl">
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
  );
}
