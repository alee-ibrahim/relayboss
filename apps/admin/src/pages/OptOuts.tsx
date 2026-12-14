import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { PlusIcon, ShieldOffIcon, UserPlusIcon } from "lucide-react";
import { useState } from "react";
import { Link, useSearchParams } from "react-router";
import { RelativeTime } from "@/components/cells";
import { ConfirmDialog, type ConfirmRequest } from "@/components/confirm-dialog";
import { ContactFormDialog, type ContactDraft } from "@/components/contact-form-dialog";
import { PageHeader } from "@/components/page-header";
import { ResponsiveDialog, ResponsiveDialogFooter } from "@/components/responsive-dialog";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api, unwrap } from "@/lib/api";
import { fmtPhone } from "@/lib/format";
import { stickyCol } from "@/lib/responsive";

const CHANNELS = ["whatsapp", "sms", "email"] as const;
type Channel = (typeof CHANNELS)[number];
type Kind = "phone" | "email";
const CHANNEL_NAMES: Record<Channel, string> = { whatsapp: "WhatsApp", sms: "SMS", email: "Email" };
/** Scope filter value for opt-outs that apply to every app. */
const GLOBAL = "*";

type OptOutItem = Awaited<ReturnType<typeof fetchOptOuts>>["items"][number];

async function fetchOptOuts(f: { app: string; channel: string; q: string }) {
  return unwrap(
    await api["opt-outs"].$get({
      query: {
        ...(f.app === GLOBAL ? { global: "true" as const } : f.app ? { app: f.app } : {}),
        ...(f.channel ? { channel: f.channel as Channel } : {}),
        ...(f.q.trim() ? { q: f.q.trim() } : {}),
      },
    }),
  );
}

export function channelLabel(o: Pick<OptOutItem, "kind" | "channel">) {
  if (o.channel) return CHANNEL_NAMES[o.channel];
  return o.kind === "email" ? "Email" : "WhatsApp + SMS";
}

/** The app's display name (its id when unknown), linked to the app; "All apps" for every-app opt-outs. */
export function OptOutScope({ app, name }: { app: string | null; name?: string | null }) {
  return app ? (
    <Link to={`/apps/${app}`} className="text-xs font-medium underline-offset-4 hover:underline" title={app}>
      {name ?? app}
    </Link>
  ) : (
    <Badge variant="secondary">All apps</Badge>
  );
}

/** The opt-out's number (readable) or email address. */
export function fmtRecipient(o: Pick<OptOutItem, "kind" | "value">) {
  return o.kind === "phone" ? fmtPhone(o.value) : o.value;
}

/**
 * Contact name (linked to the contact) over the number or address and organisation; with no contact, the number or
 * address and an "Add to contacts" action.
 */
function OptOutRecipient({ o, onAddContact, wrapName }: { o: OptOutItem; onAddContact: () => void; wrapName?: boolean }) {
  const address = fmtRecipient(o);
  if (o.contact) {
    const secondary = [o.contact.name ? address : "Unnamed contact", o.contact.organisation].filter(Boolean).join(" · ");
    return (
      <div className="min-w-0">
        <Link
          to={`/contacts/${o.contact.id}`}
          className={`block font-medium underline-offset-4 hover:underline ${wrapName ? "line-clamp-2 break-words" : "truncate"}`}
          title={o.contact.name ?? address}
        >
          {o.contact.name ?? address}
        </Link>
        {secondary && (
          <span className="block truncate text-xs text-muted-foreground tabular-nums" title={secondary}>
            {secondary}
          </span>
        )}
      </div>
    );
  }
  return (
    <div className="flex min-w-0 flex-col items-start">
      <span className={`block max-w-full font-medium tabular-nums ${wrapName ? "break-all" : "truncate"}`} title={address}>
        {address}
      </span>
      <Button variant="link" size="xs" className="h-auto p-0 text-xs text-muted-foreground" onClick={onAddContact}>
        <UserPlusIcon />
        Add to contacts
      </Button>
    </div>
  );
}

export function OptOutsPage() {
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const filter = { app: params.get("app") ?? "", channel: params.get("channel") ?? "", q: params.get("q") ?? "" };
  const setFilter = (key: "app" | "channel" | "q", value: string) =>
    setParams(
      (p) => {
        if (value) p.set(key, value);
        else p.delete(key);
        return p;
      },
      { replace: true },
    );

  const apps = useQuery({ queryKey: ["apps"], queryFn: async () => unwrap(await api.apps.$get()) });
  const list = useQuery({ queryKey: ["opt-outs", filter], queryFn: () => fetchOptOuts(filter) });
  const [adding, setAdding] = useState(false);
  const [addingContact, setAddingContact] = useState<ContactDraft | null>(null);
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const addContact = (o: OptOutItem) =>
    setAddingContact(o.kind === "phone" ? { phone: fmtPhone(o.value) } : { email: o.value });

  const remove = useMutation({
    mutationFn: async (id: string) => unwrap(await api["opt-outs"][":id"].$delete({ param: { id } })),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["opt-outs"] }),
  });
  const askRemove = (o: OptOutItem) =>
    setConfirm({
      title: `Remove the opt-out for ${o.contact?.name ?? fmtRecipient(o)}?`,
      description: `${o.app ? (o.app_name ?? o.app) : "Every app"} may message them on ${channelLabel(o)} again.`,
      action: "Remove",
      destructive: true,
      onConfirm: () => remove.mutate(o.id),
    });

  const items = list.data?.items ?? [];
  const filtered = Boolean(filter.app || filter.channel || filter.q);

  return (
    <>
      <PageHeader
        title="Opt-outs"
        description="Recipients who must not get messages, from one app or all, on one channel or all."
        actions={
          <Button onClick={() => setAdding(true)}>
            <PlusIcon />
            Add opt-out
          </Button>
        }
      />

      <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-center">
        <Input
          aria-label="Recipient"
          type="search"
          className="col-span-2 sm:w-72"
          placeholder="Search name, number or address"
          value={filter.q}
          onChange={(e) => setFilter("q", e.target.value)}
        />
        <NativeSelect aria-label="App" className="w-full sm:w-44" value={filter.app} onChange={(e) => setFilter("app", e.target.value)}>
          <NativeSelectOption value="">Any scope</NativeSelectOption>
          <NativeSelectOption value={GLOBAL}>All apps (global)</NativeSelectOption>
          {apps.data?.items.map((a) => (
            <NativeSelectOption key={a.id} value={a.id}>
              {a.name}
            </NativeSelectOption>
          ))}
        </NativeSelect>
        <NativeSelect aria-label="Channel" className="w-full sm:w-40" value={filter.channel} onChange={(e) => setFilter("channel", e.target.value)}>
          <NativeSelectOption value="">Any channel</NativeSelectOption>
          {CHANNELS.map((c) => (
            <NativeSelectOption key={c} value={c}>
              {CHANNEL_NAMES[c]}
            </NativeSelectOption>
          ))}
        </NativeSelect>
        {filtered && (
          <Button variant="ghost" className="col-span-2 sm:col-span-1" onClick={() => setParams({}, { replace: true })}>
            Clear
          </Button>
        )}
      </div>

      {(remove.error ?? list.error) && (
        <Alert variant="destructive">
          <AlertDescription>{(remove.error ?? list.error)?.message}</AlertDescription>
        </Alert>
      )}

      {list.isPending ? (
        <div className="flex flex-col gap-2">
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-12 w-full" />
        </div>
      ) : items.length === 0 ? (
        <Empty className="flex-none border py-10">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <ShieldOffIcon />
            </EmptyMedia>
            <EmptyTitle>{filtered ? "No matching opt-outs" : "No opt-outs"}</EmptyTitle>
            <EmptyDescription>
              {filtered ? "Try other filters." : "Everyone can be messaged. Add an opt-out to stop an app, or all apps, from messaging someone."}
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <>
          <ul className="flex flex-col gap-2 lg:hidden">
            {items.map((o) => (
              <li key={o.id}>
                <Card className="gap-1 p-3">
                  <div className="flex items-start justify-between gap-2 text-sm">
                    <OptOutRecipient o={o} wrapName onAddContact={() => addContact(o)} />
                    <Button variant="ghost" size="sm" className="-mr-2 -mt-1 shrink-0" onClick={() => askRemove(o)}>
                      Remove
                    </Button>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <OptOutScope app={o.app} name={o.app_name} />
                    <Badge variant="outline">{channelLabel(o)}</Badge>
                    <span className="text-muted-foreground">
                      {o.source === "app" ? "by the app" : "by an admin"} · <RelativeTime iso={o.created_at} />
                    </span>
                  </div>
                  {o.reason && <p className="text-xs text-muted-foreground">{o.reason}</p>}
                </Card>
              </li>
            ))}
          </ul>

          <Card className="gap-0 py-0 max-lg:hidden">
            <Table>
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead className={`pl-4 ${stickyCol}`}>Recipient</TableHead>
                  <TableHead>App</TableHead>
                  <TableHead>Channel</TableHead>
                  <TableHead className="max-xl:hidden">Reason</TableHead>
                  <TableHead>Added</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {items.map((o) => (
                  <TableRow key={o.id}>
                    <TableCell className={`max-w-72 pl-4 ${stickyCol}`}>
                      <OptOutRecipient o={o} onAddContact={() => addContact(o)} />
                      {o.reason && (
                        <span className="block truncate text-xs text-muted-foreground xl:hidden" title={o.reason}>
                          {o.reason}
                        </span>
                      )}
                    </TableCell>
                    <TableCell className="max-w-48 truncate">
                      <OptOutScope app={o.app} name={o.app_name} />
                    </TableCell>
                    <TableCell>
                      <Badge variant="outline">{channelLabel(o)}</Badge>
                    </TableCell>
                    <TableCell className="max-w-64 truncate text-muted-foreground max-xl:hidden" title={o.reason ?? undefined}>
                      {o.reason ?? "-"}
                    </TableCell>
                    <TableCell className="text-muted-foreground">
                      <RelativeTime iso={o.created_at} />
                      <span className="block text-xs">{o.source === "app" ? "by the app" : "by an admin"}</span>
                    </TableCell>
                    <TableCell className="pr-4 text-right">
                      <Button variant="ghost" size="sm" onClick={() => askRemove(o)}>
                        Remove
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Card>
        </>
      )}

      {adding && (
        <AddOptOutDialog
          apps={apps.data?.items ?? []}
          defaultApp={filter.app && filter.app !== GLOBAL ? filter.app : ""}
          onClose={() => setAdding(false)}
        />
      )}
      {addingContact && <ContactFormDialog initial={addingContact} onClose={() => setAddingContact(null)} />}
      <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} />
    </>
  );
}

/**
 * Add an opt-out. With `recipient` (a contact's page) the number or address is fixed: pick which one when the
 * contact has both.
 */
export function AddOptOutDialog({
  apps,
  defaultApp,
  recipient,
  onClose,
}: {
  apps: Array<{ id: string; name: string; optOutLockedChannels: string[] }>;
  defaultApp: string;
  recipient?: { phone: string | null; email: string | null };
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [kind, setKind] = useState<Kind>(recipient && !recipient.phone ? "email" : "phone");
  const [typed, setValue] = useState("");
  const value = recipient ? ((kind === "phone" ? recipient.phone : recipient.email) ?? "") : typed;
  const [app, setApp] = useState(defaultApp);
  const [channel, setChannel] = useState<"" | Channel>("");
  const [reason, setReason] = useState("");
  const channels: Channel[] = kind === "email" ? [] : ["whatsapp", "sms"];
  const locked = apps.find((a) => a.id === app)?.optOutLockedChannels ?? [];
  const lockedHere = (channel ? [channel] : kind === "email" ? ["email"] : ["whatsapp", "sms"]).filter((c) => locked.includes(c));

  const add = useMutation({
    mutationFn: async () =>
      unwrap(
        await api["opt-outs"].$post({
          json: {
            kind,
            value,
            app: app || null,
            channel: channel || null,
            ...(reason.trim() ? { reason: reason.trim() } : {}),
          },
        }),
      ),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["opt-outs"] });
      void qc.invalidateQueries({ queryKey: ["contact"] });
      onClose();
    },
  });

  return (
    <ResponsiveDialog open onClose={onClose} title="Add opt-out" className="sm:max-w-md">
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          add.mutate();
        }}
      >
        {recipient ? (
          <div className="flex flex-col gap-2">
            <Label htmlFor="opt-out-recipient">Recipient</Label>
            <NativeSelect
              id="opt-out-recipient"
              className="w-full"
              disabled={!(recipient.phone && recipient.email)}
              value={kind}
              onChange={(e) => {
                setKind(e.target.value as Kind);
                setChannel("");
              }}
            >
              {recipient.phone && <NativeSelectOption value="phone">Phone {recipient.phone}</NativeSelectOption>}
              {recipient.email && <NativeSelectOption value="email">Email {recipient.email}</NativeSelectOption>}
            </NativeSelect>
          </div>
        ) : (
          <div className="grid grid-cols-[auto_1fr] gap-2">
            <NativeSelect
              aria-label="Type"
              value={kind}
              onChange={(e) => {
                setKind(e.target.value as Kind);
                setChannel("");
              }}
            >
              <NativeSelectOption value="phone">Phone</NativeSelectOption>
              <NativeSelectOption value="email">Email</NativeSelectOption>
            </NativeSelect>
            <Input
              aria-label={kind === "phone" ? "Phone number" : "Email address"}
              autoFocus
              type={kind === "email" ? "email" : "tel"}
              placeholder={kind === "phone" ? "+1 202 555 0101" : "someone@example.com"}
              value={typed}
              onChange={(e) => setValue(e.target.value)}
            />
          </div>
        )}
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="flex flex-col gap-2">
            <Label htmlFor="opt-out-app">From</Label>
            <NativeSelect id="opt-out-app" className="w-full" value={app} onChange={(e) => setApp(e.target.value)}>
              <NativeSelectOption value="">All apps</NativeSelectOption>
              {apps.map((a) => (
                <NativeSelectOption key={a.id} value={a.id}>
                  {a.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="opt-out-channel">On</Label>
            <NativeSelect
              id="opt-out-channel"
              className="w-full"
              disabled={kind === "email"}
              value={channel}
              onChange={(e) => setChannel(e.target.value as "" | Channel)}
            >
              <NativeSelectOption value="">{kind === "email" ? "Email" : "All channels"}</NativeSelectOption>
              {channels.map((c) => (
                <NativeSelectOption key={c} value={c}>
                  {CHANNEL_NAMES[c]} only
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        </div>
        <div className="flex flex-col gap-2">
          <Label htmlFor="opt-out-reason">Reason</Label>
          <Input id="opt-out-reason" placeholder="Optional" value={reason} onChange={(e) => setReason(e.target.value)} />
        </div>
        {lockedHere.length > 0 && (
          <Alert>
            <AlertDescription>
              This app ignores opt-outs on {lockedHere.map((c) => CHANNEL_NAMES[c as Channel]).join(" and ")} (set on the app page), so
              this opt-out has no effect there.
            </AlertDescription>
          </Alert>
        )}
        {add.error && (
          <Alert variant="destructive">
            <AlertDescription>{add.error.message}</AlertDescription>
          </Alert>
        )}
        <ResponsiveDialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" disabled={!value.trim() || add.isPending}>
            Add
          </Button>
        </ResponsiveDialogFooter>
      </form>
    </ResponsiveDialog>
  );
}
