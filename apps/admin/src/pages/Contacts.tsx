import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ContactRoundIcon, SearchIcon } from "lucide-react";
import { useDeferredValue, useState } from "react";
import { useSearchParams } from "react-router";
import { RelativeTime } from "@/components/cells";
import { ConfirmDialog, type ConfirmRequest } from "@/components/confirm-dialog";
import { PageHeader } from "@/components/page-header";
import { TONE } from "@/components/status-badge";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api, unwrap, type Contact } from "@/lib/api";

const FILTERS = {
  all: { label: "All contacts", query: {} },
  confirmed: { label: "WhatsApp confirmed", query: { whatsapp_confirmed: "true" } },
  unconfirmed: { label: "Not confirmed", query: { whatsapp_confirmed: "false" } },
  on: { label: "On WhatsApp", query: { on_whatsapp: "true" } },
  off: { label: "Not on WhatsApp", query: { on_whatsapp: "false" } },
} as const;
type FilterKey = keyof typeof FILTERS;

/** Whether the last lookup found the number on WhatsApp. The confirmed flag is the checkbox, not a badge. */
function WhatsAppBadge({ c }: { c: Contact }) {
  return (
    <Badge variant="outline" className={c.on_whatsapp ? undefined : TONE.muted}>
      {c.on_whatsapp ? "on WhatsApp" : "not on WhatsApp"}
    </Badge>
  );
}

/** In the table the column header names the checkbox, so the visible label is left out there. */
function ConfirmedToggle({ c, onToggle, disabled, label = true }: { c: Contact; onToggle: (c: Contact) => void; disabled: boolean; label?: boolean }) {
  return (
    <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm lg:min-h-8">
      <Checkbox checked={c.whatsapp_confirmed} disabled={disabled} onCheckedChange={() => onToggle(c)} aria-label={`WhatsApp confirmed for ${c.phone}`} />
      {label && "WhatsApp confirmed"}
    </label>
  );
}

function ConfirmedBy({ c }: { c: Contact }) {
  if (!c.whatsapp_confirmed_at) return <span className="text-muted-foreground">-</span>;
  return (
    <span className="text-muted-foreground">
      {c.whatsapp_confirmed ? "Ticked" : "Unticked"} by {c.whatsapp_confirmed_by ?? "unknown"}, <RelativeTime iso={c.whatsapp_confirmed_at} />
    </span>
  );
}

/** Numbers RelayBoss has looked up on WhatsApp, and the hand-set "WhatsApp confirmed" flag. */
export function ContactsPage() {
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const [q, setQ] = useState(params.get("q") ?? "");
  const filter = (params.get("filter") as FilterKey | null) ?? "all";
  const deferredQ = useDeferredValue(q.trim());
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);

  const list = useQuery({
    queryKey: ["contacts", deferredQ, filter],
    queryFn: async () =>
      unwrap(await api.contacts.$get({ query: { ...(deferredQ ? { q: deferredQ } : {}), ...FILTERS[filter]?.query } })),
  });

  const save = useMutation({
    mutationFn: async (v: { phone: string; confirmed: boolean }) =>
      unwrap(await api.contacts[":phone"]["whatsapp-confirmed"].$put({ param: { phone: v.phone }, json: { confirmed: v.confirmed } })),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["contacts"] }),
  });

  const toggle = (c: Contact) => {
    const confirmed = !c.whatsapp_confirmed;
    setConfirm(
      confirmed
        ? {
            title: `Mark ${c.phone} as WhatsApp confirmed?`,
            description:
              "Use this only if you know this person gets WhatsApp messages although their phone sends no delivery receipts. " +
              "WhatsApp messages to this number will then get no backup SMS, also those waiting now. If a WhatsApp send fails, or the number leaves WhatsApp, SMS is still used.",
            action: "Mark confirmed",
            onConfirm: () => save.mutate({ phone: c.phone, confirmed }),
          }
        : {
            title: `Remove WhatsApp confirmed from ${c.phone}?`,
            description: `Messages to this number get a backup SMS again when no WhatsApp delivery receipt arrives in time.`,
            action: "Remove",
            destructive: true,
            onConfirm: () => save.mutate({ phone: c.phone, confirmed }),
          },
    );
  };

  const setFilter = (f: FilterKey) => {
    const next = new URLSearchParams(params);
    if (f === "all") next.delete("filter");
    else next.set("filter", f);
    setParams(next, { replace: true });
  };

  const setSearch = (v: string) => {
    setQ(v);
    const next = new URLSearchParams(params);
    if (v.trim()) next.set("q", v.trim());
    else next.delete("q");
    setParams(next, { replace: true });
  };

  const items = list.data?.items;
  const error = save.error ?? list.error;

  return (
    <>
      <PageHeader title="Contacts" description="Numbers looked up on WhatsApp. Mark a number WhatsApp confirmed to stop its backup SMS." />
      <Card size="sm">
        <CardHeader>
          <CardTitle>What "WhatsApp confirmed" does</CardTitle>
          <CardDescription>
            Some phones get WhatsApp messages but never send delivery receipts, so they also get the backup SMS. Tick a
            number you have checked by hand: it gets no backup SMS while WhatsApp accepts the message. Nothing is ticked automatically.
          </CardDescription>
        </CardHeader>
      </Card>

      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <InputGroup className="sm:max-w-xs">
          <InputGroupInput
            aria-label="Search phone number"
            inputMode="tel"
            className="text-base md:text-sm"
            placeholder="Search number"
            value={q}
            onChange={(e) => setSearch(e.target.value)}
          />
          <InputGroupAddon>
            <SearchIcon />
          </InputGroupAddon>
        </InputGroup>
        <NativeSelect aria-label="Filter" className="max-sm:w-full" value={filter} onChange={(e) => setFilter(e.target.value as FilterKey)}>
          {Object.entries(FILTERS).map(([k, f]) => (
            <NativeSelectOption key={k} value={k}>
              {f.label}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>

      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error.message}</AlertDescription>
        </Alert>
      )}

      {list.isPending ? (
        <div className="flex flex-col gap-2">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-12 w-full" />
          ))}
        </div>
      ) : items?.length === 0 ? (
        <Empty className="flex-none border py-10">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <ContactRoundIcon />
            </EmptyMedia>
            <EmptyTitle>{deferredQ || filter !== "all" ? "No matching contacts" : "No contacts"}</EmptyTitle>
            <EmptyDescription>
              {deferredQ || filter !== "all"
                ? "Nothing matches this search or filter."
                : "A number shows up here once RelayBoss has sent to it with auto routing."}
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <>
          {/* Below lg: one compact card per contact. */}
          <ul className="flex flex-col gap-2 lg:hidden">
            {items?.map((c) => (
              <li key={c.phone}>
                <Card className="gap-1 p-3">
                  <div className="flex items-start justify-between gap-2">
                    <span className="min-w-0 break-all text-sm font-medium">{c.phone}</span>
                    <WhatsAppBadge c={c} />
                  </div>
                  <div className="text-xs text-muted-foreground">
                    Checked <RelativeTime iso={c.checked_at} /> · {c.provider}
                  </div>
                  <ConfirmedToggle c={c} onToggle={toggle} disabled={save.isPending} />
                  {c.whatsapp_confirmed_at && (
                    <div className="text-xs">
                      <ConfirmedBy c={c} />
                    </div>
                  )}
                </Card>
              </li>
            ))}
          </ul>

          {/* lg and up: a table. */}
          <Card className="gap-0 py-0 max-lg:hidden">
            <Table>
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead className="pl-4">Phone</TableHead>
                  <TableHead>WhatsApp</TableHead>
                  <TableHead className="max-xl:hidden">Last lookup</TableHead>
                  <TableHead>WhatsApp confirmed</TableHead>
                  <TableHead className="pr-4">Changed</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {items?.map((c) => (
                  <TableRow key={c.phone}>
                    <TableCell className="pl-4 font-medium">{c.phone}</TableCell>
                    <TableCell>
                      <WhatsAppBadge c={c} />
                    </TableCell>
                    <TableCell className="text-muted-foreground max-xl:hidden">
                      <RelativeTime iso={c.checked_at} /> · {c.provider}
                    </TableCell>
                    <TableCell>
                      <ConfirmedToggle c={c} onToggle={toggle} disabled={save.isPending} label={false} />
                    </TableCell>
                    <TableCell className="pr-4 text-xs whitespace-normal">
                      <ConfirmedBy c={c} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Card>
        </>
      )}

      <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} />
    </>
  );
}
