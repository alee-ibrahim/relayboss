import { useQuery } from "@tanstack/react-query";
import { ContactRoundIcon, PlusIcon, SearchIcon } from "lucide-react";
import { useDeferredValue, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { RelativeTime } from "@/components/cells";
import { ContactFormDialog } from "@/components/contact-form-dialog";
import { PageHeader } from "@/components/page-header";
import { TONE } from "@/components/status-badge";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api, contactLabel, unwrap, type Contact } from "@/lib/api";

const FILTERS = {
  all: { label: "All contacts", query: {} },
  confirmed: { label: "WhatsApp confirmed", query: { whatsapp_confirmed: "true" } },
  unconfirmed: { label: "Not WhatsApp confirmed", query: { whatsapp_confirmed: "false" } },
  on: { label: "On WhatsApp", query: { on_whatsapp: "true" } },
  off: { label: "Not on WhatsApp", query: { on_whatsapp: "false" } },
} as const;
type FilterKey = keyof typeof FILTERS;

/** Last WhatsApp lookup of the number, and the hand-set confirmed tick. */
export function WhatsAppBadges({ c }: { c: Pick<Contact, "phone" | "whatsapp" | "whatsapp_confirmed"> }) {
  if (!c.phone) return null;
  return (
    <span className="flex flex-wrap gap-1">
      {c.whatsapp_confirmed ? (
        <Badge variant="outline" className={TONE.success}>
          WhatsApp confirmed
        </Badge>
      ) : c.whatsapp ? (
        <Badge variant="outline" className={c.whatsapp.on_whatsapp ? undefined : TONE.muted}>
          {c.whatsapp.on_whatsapp ? "On WhatsApp" : "Not on WhatsApp"}
        </Badge>
      ) : null}
    </span>
  );
}

function Name({ c }: { c: Contact }) {
  return c.name ? <>{c.name}</> : <span className="text-muted-foreground">No name</span>;
}

/** The address book: people with a name, phone, email, organisation and notes. */
export function ContactsPage() {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const [q, setQ] = useState(params.get("q") ?? "");
  const filter = (params.get("filter") as FilterKey | null) ?? "all";
  const deferredQ = useDeferredValue(q.trim());
  const [adding, setAdding] = useState(false);

  const list = useQuery({
    queryKey: ["contacts", deferredQ, filter],
    queryFn: async () => unwrap(await api.contacts.$get({ query: { ...(deferredQ ? { q: deferredQ } : {}), ...FILTERS[filter]?.query } })),
  });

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
  const filtered = Boolean(deferredQ || filter !== "all");

  return (
    <>
      <PageHeader
        title="Contacts"
        description="People you message, with their numbers, addresses, opt-outs and WhatsApp status."
        actions={
          <Button onClick={() => setAdding(true)}>
            <PlusIcon />
            Add contact
          </Button>
        }
      />

      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <InputGroup className="sm:max-w-xs">
          <InputGroupInput
            aria-label="Search contacts"
            type="search"
            className="text-base md:text-sm"
            placeholder="Search name, phone, email or Entra id"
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

      {list.error && (
        <Alert variant="destructive">
          <AlertDescription>{list.error.message}</AlertDescription>
        </Alert>
      )}

      {list.isPending ? (
        <div className="flex flex-col gap-2">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-14 w-full" />
          ))}
        </div>
      ) : items?.length === 0 ? (
        <Empty className="flex-none border py-10">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <ContactRoundIcon />
            </EmptyMedia>
            <EmptyTitle>{filtered ? "No matching contacts" : "No contacts yet"}</EmptyTitle>
            <EmptyDescription>
              {filtered ? "Nothing matches this search or filter." : "Add the people you message to see their names in the message log."}
            </EmptyDescription>
          </EmptyHeader>
          {!filtered && (
            <EmptyContent>
              <Button onClick={() => setAdding(true)}>
                <PlusIcon />
                Add contact
              </Button>
            </EmptyContent>
          )}
        </Empty>
      ) : (
        <>
          {/* Below lg: one compact card per contact. */}
          <ul className="flex flex-col gap-2 lg:hidden">
            {items?.map((c) => (
              <li key={c.id}>
                <Link to={`/contacts/${c.id}`} className="block rounded-xl focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none">
                  <Card className="gap-1 p-3 active:bg-muted/50">
                    <div className="flex items-start justify-between gap-2">
                      <span className="min-w-0 truncate text-sm font-medium">
                        <Name c={c} />
                      </span>
                      <WhatsAppBadges c={c} />
                    </div>
                    <div className="min-w-0 truncate text-xs text-muted-foreground">{[c.phone, c.email].filter(Boolean).join(" · ")}</div>
                    {c.organisation && <div className="truncate text-xs text-muted-foreground">{c.organisation}</div>}
                  </Card>
                </Link>
              </li>
            ))}
          </ul>

          {/* lg and up: a table. */}
          <Card className="gap-0 py-0 max-lg:hidden">
            <Table className="table-fixed">
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead className="w-[27%] pl-4">Name</TableHead>
                  <TableHead className="w-[17%]">Phone</TableHead>
                  <TableHead className="w-[30%]">Email</TableHead>
                  <TableHead className="w-[26%] xl:w-[20%]">WhatsApp</TableHead>
                  <TableHead className="w-[12%] pr-4 text-right max-xl:hidden">Updated</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {items?.map((c) => (
                  <TableRow key={c.id} className="cursor-pointer" onClick={() => navigate(`/contacts/${c.id}`)}>
                    <TableCell className="pl-4">
                      <Link
                        to={`/contacts/${c.id}`}
                        onClick={(e) => e.stopPropagation()}
                        className="block truncate font-medium hover:underline"
                        title={contactLabel(c)}
                      >
                        <Name c={c} />
                      </Link>
                      {c.organisation && (
                        <span className="block truncate text-xs text-muted-foreground" title={c.organisation}>
                          {c.organisation}
                        </span>
                      )}
                    </TableCell>
                    <TableCell className="truncate tabular-nums">{c.phone ?? <span className="text-muted-foreground">-</span>}</TableCell>
                    <TableCell className="truncate" title={c.email ?? undefined}>
                      {c.email ?? <span className="text-muted-foreground">-</span>}
                    </TableCell>
                    <TableCell>
                      <WhatsAppBadges c={c} />
                    </TableCell>
                    <TableCell className="pr-4 text-right text-muted-foreground max-xl:hidden">
                      <RelativeTime iso={c.updated_at} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Card>
        </>
      )}

      {adding && <ContactFormDialog onClose={() => setAdding(false)} onSaved={(c) => navigate(`/contacts/${c.id}`)} />}
    </>
  );
}
