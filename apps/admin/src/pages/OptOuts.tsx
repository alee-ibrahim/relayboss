import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api, unwrap } from "@/lib/api";
import { stickyColPage } from "@/lib/responsive";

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
    <div className="flex flex-col gap-4">
      <p className="text-muted-foreground">Numbers and addresses here never get messages on any channel.</p>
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
          Add
        </Button>
      </form>
      {(add.error ?? list.error) && (
        <Alert variant="destructive">
          <AlertDescription>{(add.error ?? list.error)?.message}</AlertDescription>
        </Alert>
      )}
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className={stickyColPage}>Value</TableHead>
            <TableHead>Type</TableHead>
            <TableHead>Reason</TableHead>
            <TableHead>Added</TableHead>
            <TableHead />
          </TableRow>
        </TableHeader>
        <TableBody>
          {list.data?.items.map((o) => (
            <TableRow key={`${o.kind}:${o.value}`}>
              <TableCell className={stickyColPage}>{o.value}</TableCell>
              <TableCell>{o.kind}</TableCell>
              <TableCell>{o.reason ?? "-"}</TableCell>
              <TableCell>{new Date(o.createdAt).toLocaleString()}</TableCell>
              <TableCell className="text-right">
                <Button variant="ghost" size="sm" onClick={() => remove.mutate({ kind: o.kind, value: o.value })}>
                  Remove
                </Button>
              </TableCell>
            </TableRow>
          ))}
          {list.data?.items.length === 0 && (
            <TableRow>
              <TableCell colSpan={5}>No opt-outs.</TableCell>
            </TableRow>
          )}
        </TableBody>
      </Table>
    </div>
  );
}
