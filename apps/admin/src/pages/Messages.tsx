import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { ChevronLeftIcon, ChevronRightIcon, RefreshCwIcon, SearchIcon, SlidersHorizontalIcon, XIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { useSearchParams } from "react-router";
import { DateRangeFilter, fmtDayRange } from "@/components/date-range-filter";
import { FacetedFilter, type FacetOption } from "@/components/faceted-filter";
import { MessageCards, MessagesEmpty, MessageTable } from "@/components/message-table";
import { PageHeader } from "@/components/page-header";
import { CHANNEL_LABEL, ChannelIcon } from "@/components/status-badge";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardFooter } from "@/components/ui/card";
import { Drawer, DrawerContent, DrawerFooter, DrawerHeader, DrawerTitle, DrawerTrigger } from "@/components/ui/drawer";
import { Input } from "@/components/ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Label } from "@/components/ui/label";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { useIsMobile } from "@/hooks/use-mobile";
import { api, unwrap } from "@/lib/api";
import { localDayIso } from "@/lib/format";

const CHANNELS = ["whatsapp", "sms", "email", "push"] as const;
const STATUSES = ["queued", "sending", "sent", "delivered", "partial", "failed"] as const;
const DELIVERY_STATUSES = ["queued", "sent", "delivered", "read", "failed", "fallback", "skipped", "cancelled"] as const;
const PAGE_SIZE = 50;

type Channel = (typeof CHANNELS)[number];
type Status = (typeof STATUSES)[number];
type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

const FILTER_KEYS = ["app", "channel", "status", "delivery_status", "from", "to", "q"] as const;
type FilterKey = (typeof FILTER_KEYS)[number];
type FacetKey = "app" | "channel" | "status" | "delivery_status";

const FACET_LABEL: Record<FacetKey, string> = {
  app: "App",
  channel: "Channel",
  status: "Status",
  delivery_status: "Delivery",
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PHONE = /^\+?[\d\s()-]{5,}$/;

/**
 * One search box for both kinds of search: a message id, email address or phone number is an exact
 * lookup (q); anything else is a case-insensitive match on the subject or text (search).
 */
function searchQuery(value: string): { q?: string; search?: string } {
  const v = value.trim();
  if (!v) return {};
  if (UUID.test(v) || v.includes("@") || PHONE.test(v)) return { q: v };
  return v.length >= 2 ? { search: v } : {};
}

/** Every message sent, newest first: filters live in the URL, pages are cursor-based. */
export function MessagesPage() {
  const [params, setParams] = useSearchParams();
  const f = Object.fromEntries(FILTER_KEYS.map((k) => [k, params.get(k) ?? ""])) as Record<FilterKey, string>;
  const [search, setSearch] = useState(f.q);
  // Cursors of the pages before the current one, and the current page's cursor.
  const [stack, setStack] = useState<string[]>([]);
  const [cursor, setCursor] = useState<string | undefined>(undefined);

  const setFilters = (values: Partial<Record<FilterKey, string>>) => {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(values)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    setParams(next, { replace: true });
    setStack([]);
    setCursor(undefined);
  };
  const setFilter = (key: FilterKey, value: string) => setFilters({ [key]: value });

  // The search box applies itself after a short pause in typing.
  useEffect(() => {
    const q = search.trim();
    if (q === (params.get("q") ?? "")) return;
    const t = setTimeout(() => setFilter("q", q), 400);
    return () => clearTimeout(t);
  });

  const apps = useQuery({ queryKey: ["apps"], queryFn: async () => unwrap(await api.apps.$get()) });

  const list = useQuery({
    queryKey: ["messages", f, cursor],
    placeholderData: keepPreviousData,
    refetchInterval: cursor ? false : 15_000,
    queryFn: async () =>
      unwrap(
        await api.messages.$get({
          query: {
            limit: String(PAGE_SIZE),
            ...(f.app ? { app: f.app } : {}),
            ...(f.channel ? { channel: f.channel as Channel } : {}),
            ...(f.status ? { status: f.status as Status } : {}),
            ...(f.delivery_status ? { delivery_status: f.delivery_status as DeliveryStatus } : {}),
            ...(f.from ? { from: localDayIso(f.from) } : {}),
            ...(f.to ? { to: localDayIso(f.to, 1) } : {}),
            ...searchQuery(f.q),
            ...(cursor ? { cursor } : {}),
          },
        }),
      ),
  });

  const filtered = FILTER_KEYS.some((k) => f[k]);

  const facets: Record<FacetKey, FacetOption[]> = {
    app: (apps.data?.items ?? []).map((a) => ({ value: a.id, label: a.name })),
    channel: CHANNELS.map((c) => ({ value: c, label: CHANNEL_LABEL[c]!, icon: <ChannelIcon channel={c} className="size-4 text-muted-foreground" /> })),
    status: STATUSES.map((s) => ({ value: s, label: s })),
    delivery_status: DELIVERY_STATUSES.map((s) => ({ value: s, label: s })),
  };
  const facetLabel = (key: FacetKey) => facets[key].find((o) => o.value === f[key])?.label ?? f[key];

  const isMobile = useIsMobile();
  const [filtersOpen, setFiltersOpen] = useState(false);
  // Filters other than the free-text search, counted on the phone's "Filters" button.
  const activeFilters = FILTER_KEYS.filter((k) => k !== "q" && f[k]).length;
  const clearAll = () => {
    setSearch("");
    setParams(new URLSearchParams(), { replace: true });
    setStack([]);
    setCursor(undefined);
  };

  const items = list.data?.items;
  const first = stack.length * PAGE_SIZE + 1;
  const canPrev = stack.length > 0 || !!cursor;
  const canNext = !!list.data?.next_cursor && !list.isPlaceholderData;
  const prevPage = () => {
    const prev = [...stack];
    const c = prev.pop();
    setStack(prev);
    setCursor(c || undefined);
  };
  const nextPage = () => {
    setStack([...stack, cursor ?? ""]);
    setCursor(list.data?.next_cursor ?? undefined);
  };
  const pager = (
    <>
      <Button variant="outline" size="sm" disabled={!canPrev} onClick={prevPage}>
        <ChevronLeftIcon />
        Previous
      </Button>
      <Button variant="outline" size="sm" disabled={!canNext} onClick={nextPage}>
        Next
        <ChevronRightIcon />
      </Button>
    </>
  );

  const empty = (
    <MessagesEmpty
      filtered={filtered}
      action={
        filtered && (
          <Button variant="outline" size="sm" onClick={clearAll}>
            Clear filters
          </Button>
        )
      }
    />
  );

  // Phones: the filters as labelled native selects in a bottom drawer.
  const mobileFilterFields = (
    <>
      {(["app", "channel", "delivery_status", "status"] as const).map((key) => (
        <div key={key} className="flex flex-col gap-1">
          <Label htmlFor={key}>{key === "status" ? "Message" : FACET_LABEL[key]}</Label>
          <NativeSelect id={key} className="w-full" value={f[key]} onChange={(e) => setFilter(key, e.target.value)}>
            <NativeSelectOption value="">Any</NativeSelectOption>
            {facets[key].map((o) => (
              <NativeSelectOption key={o.value} value={o.value}>
                {o.label}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      ))}
      <div className="flex flex-col gap-1">
        <Label htmlFor="from">From</Label>
        <Input id="from" type="date" value={f.from} onChange={(e) => setFilter("from", e.target.value)} />
      </div>
      <div className="flex flex-col gap-1">
        <Label htmlFor="to">To</Label>
        <Input id="to" type="date" value={f.to} onChange={(e) => setFilter("to", e.target.value)} />
      </div>
    </>
  );

  const chips = [
    ...(Object.keys(FACET_LABEL) as FacetKey[])
      .filter((k) => f[k])
      .map((k) => ({ key: k, label: `${FACET_LABEL[k]}: ${facetLabel(k)}`, clear: () => setFilter(k, "") })),
    ...(f.from || f.to ? [{ key: "date", label: `Date: ${fmtDayRange(f.from, f.to)}`, clear: () => setFilters({ from: "", to: "" }) }] : []),
    ...(f.q
      ? [
          {
            key: "q",
            label: `Search: ${f.q}`,
            clear: () => {
              setSearch("");
              setFilter("q", "");
            },
          },
        ]
      : []),
  ];

  return (
    <>
      <PageHeader
        title="Messages"
        description="Every message sent through RelayBoss, newest first. Open one for its deliveries, content and events."
        actions={
          <Button variant="outline" size="sm" onClick={() => void list.refetch()} disabled={list.isFetching}>
            <RefreshCwIcon className={list.isFetching ? "animate-spin" : undefined} />
            Refresh
          </Button>
        }
      />

      {isMobile ? (
        <div className="flex flex-col gap-2">
          <InputGroup className="h-10">
            <InputGroupAddon>
              <SearchIcon />
            </InputGroupAddon>
            <InputGroupInput
              id="q"
              type="search"
              aria-label="Search"
              placeholder="Subject, content, recipient or id"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </InputGroup>
          <div className="flex gap-2">
            <Drawer open={filtersOpen} onOpenChange={setFiltersOpen} showSwipeHandle>
              <DrawerTrigger render={<Button variant="outline" className="flex-1" />}>
                <SlidersHorizontalIcon />
                Filters
                {activeFilters > 0 && <Badge variant="secondary">{activeFilters}</Badge>}
              </DrawerTrigger>
              <DrawerContent>
                <DrawerHeader>
                  <DrawerTitle>Filters</DrawerTitle>
                </DrawerHeader>
                <div className="grid min-h-0 gap-3 overflow-y-auto p-4">{mobileFilterFields}</div>
                <DrawerFooter className="flex-row pb-[max(1rem,env(safe-area-inset-bottom))]">
                  {filtered && (
                    <Button variant="outline" className="flex-1" onClick={clearAll}>
                      Clear all
                    </Button>
                  )}
                  <Button className="flex-1" onClick={() => setFiltersOpen(false)}>
                    Show messages
                  </Button>
                </DrawerFooter>
              </DrawerContent>
            </Drawer>
            {filtered && (
              <Button variant="ghost" onClick={clearAll}>
                Clear
              </Button>
            )}
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <InputGroup className="w-72">
              <InputGroupAddon>
                <SearchIcon />
              </InputGroupAddon>
              <InputGroupInput
                id="q"
                aria-label="Search"
                placeholder="Search subject, content, recipient or id…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </InputGroup>
            {(Object.keys(FACET_LABEL) as FacetKey[]).map((k) => (
              <FacetedFilter key={k} title={FACET_LABEL[k]} options={facets[k]} value={f[k]} onChange={(v) => setFilter(k, v)} />
            ))}
            <DateRangeFilter from={f.from} to={f.to} onChange={(from, to) => setFilters({ from, to })} />
            {filtered && (
              <Button variant="ghost" size="sm" onClick={clearAll}>
                Reset
                <XIcon />
              </Button>
            )}
          </div>
          {chips.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              {chips.map((c) => (
                <Badge key={c.key} variant="secondary" className="h-6 gap-1 pr-0.5 font-normal">
                  <span className="max-w-64 truncate">{c.label}</span>
                  <Button variant="ghost" size="icon-xs" className="size-5 rounded-full" aria-label={`Remove ${c.label}`} onClick={c.clear}>
                    <XIcon />
                  </Button>
                </Badge>
              ))}
            </div>
          )}
        </div>
      )}

      {list.error && (
        <Alert variant="destructive">
          <AlertDescription>{list.error.message}</AlertDescription>
        </Alert>
      )}

      <div className="flex flex-col gap-3 lg:hidden">
        <MessageCards items={items} loading={list.isPending} empty={empty} />
        <div className="flex items-center justify-end gap-2 text-sm text-muted-foreground">
          <span>Page {stack.length + 1}</span>
          {pager}
        </div>
      </div>

      <Card className="hidden gap-0 py-0 lg:flex">
        <MessageTable items={items} loading={list.isPending} rows={10} empty={empty} />
        <CardFooter className="justify-between border-t py-3 text-sm text-muted-foreground">
          <span className="tabular-nums">
            {items && items.length > 0 ? `Showing ${first}–${first + items.length - 1}` : "No results"}
            {list.data?.next_cursor ? " · more available" : ""}
          </span>
          <div className="flex items-center gap-2">
            <span className="mr-1 tabular-nums">Page {stack.length + 1}</span>
            {pager}
          </div>
        </CardFooter>
      </Card>
    </>
  );
}
