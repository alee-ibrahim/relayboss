import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api, unwrap } from "@/lib/api";
import { stickyCol } from "@/lib/responsive";
import { RelativeTime } from "@/components/cells";
import { PageHeader } from "@/components/page-header";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { PlusIcon, ShieldOffIcon } from "lucide-react";

export function OptOutsPage() {
  const qc = useQueryClient();
  const list = useQuery({ queryKey: ["opt-outs"], queryFn: async () => unwrap(await api["opt-outs"].$get()) });
  const [kind, setKind] = useState<"phone" | "email">("phone");
  const [value, setValue] = useState("");
  const [reason, setReason] = useState("");

  const add = useMutation({
    mutationFn: async () => unwrap(await api["opt-outs"].$post({ json: { kind, value, ...(reason ? { reason } : {}) } })),
    onSuccess: () => {
      setValue("");
      setReason("");
      void qc.invalidateQueries({ queryKey: ["opt-outs"] });
    },
  });
  const remove = useMutation({
    mutationFn: async (v: { kind: string; value: string }) => unwrap(await api["opt-outs"][":kind"][":value"].$delete({ param: v })),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["opt-outs"] }),
  });

  return (
    <>
      <PageHeader title="Opt-outs" description="Numbers and addresses here never get messages on any channel." />
      <Card>
        <CardHeader>
          <CardTitle>Add an opt-out</CardTitle>
          <CardDescription>Takes effect for the next message; queued deliveries to it are skipped.</CardDescription>
        </CardHeader>
        <CardContent>
      <form
        className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-end"
        onSubmit={(e) => {
          e.preventDefault();
          add.mutate();
        }}
      >
        <NativeSelect aria-label="Type" className="max-sm:w-full" value={kind} onChange={(e) => setKind(e.target.value as "phone" | "email")}>
          <NativeSelectOption value="phone">Phone</NativeSelectOption>
          <NativeSelectOption value="email">Email</NativeSelectOption>
        </NativeSelect>
        <Input aria-label="Phone or email" className="sm:w-64" placeholder={kind === "phone" ? "+960 7xx xxxx" : "someone@example.com"} value={value} onChange={(e) => setValue(e.target.value)} />
        <Input aria-label="Reason" className="sm:w-64" placeholder="Reason (optional)" value={reason} onChange={(e) => setReason(e.target.value)} />
        <Button type="submit" disabled={!value || add.isPending}>
          <PlusIcon />
          Add
        </Button>
      </form>
        </CardContent>
      </Card>
      {(add.error ?? list.error) && (
        <Alert variant="destructive">
          <AlertDescription>{(add.error ?? list.error)?.message}</AlertDescription>
        </Alert>
      )}
      <Card className="gap-0 py-0">
      <Table>
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead className={`pl-4 ${stickyCol}`}>Value</TableHead>
            <TableHead>Type</TableHead>
            <TableHead>Reason</TableHead>
            <TableHead>Added</TableHead>
            <TableHead />
          </TableRow>
        </TableHeader>
        <TableBody>
          {list.data?.items.map((o) => (
            <TableRow key={`${o.kind}:${o.value}`}>
              <TableCell className={`pl-4 font-medium ${stickyCol}`}>{o.value}</TableCell>
              <TableCell>
                <Badge variant="outline">{o.kind}</Badge>
              </TableCell>
              <TableCell className="text-muted-foreground">{o.reason ?? "-"}</TableCell>
              <TableCell className="text-muted-foreground">
                <RelativeTime iso={o.createdAt} />
              </TableCell>
              <TableCell className="pr-4 text-right">
                <Button variant="ghost" size="sm" onClick={() => remove.mutate({ kind: o.kind, value: o.value })}>
                  Remove
                </Button>
              </TableCell>
            </TableRow>
          ))}
          {list.data?.items.length === 0 && (
            <TableRow className="hover:bg-transparent">
              <TableCell colSpan={5}>
                <Empty className="border-0 py-10">
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      <ShieldOffIcon />
                    </EmptyMedia>
                    <EmptyTitle>No opt-outs</EmptyTitle>
                    <EmptyDescription>Everyone can be messaged. Add a number or address above to stop that.</EmptyDescription>
                  </EmptyHeader>
                </Empty>
              </TableCell>
            </TableRow>
          )}
        </TableBody>
      </Table>
      </Card>
    </>
  );
}
