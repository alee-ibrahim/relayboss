import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeftIcon, InboxIcon, PencilIcon, PlusIcon, ShieldOffIcon, Trash2Icon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { RelativeTime } from "@/components/cells";
import { ConfirmDialog, type ConfirmRequest } from "@/components/confirm-dialog";
import { ContactFormDialog } from "@/components/contact-form-dialog";
import { messageTitle } from "@/components/message-table";
import { InboxCard, NoPersonCard, PushDevicesCard } from "@/components/person-cards";
import { PageHeader } from "@/components/page-header";
import { ChannelStatus, StatusBadge } from "@/components/status-badge";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import { api, contactLabel, unwrap, type ContactDetail } from "@/lib/api";
import { AddOptOutDialog, channelLabel, OptOutScope } from "@/pages/OptOuts";

type OptOut = ContactDetail["opt_outs"][number];

/** Dhivehi (Thaana) text is shown right to left and about 1.3x larger. */
const THAANA = /\p{Script=Thaana}/u;

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-sm break-words">{children || <span className="text-muted-foreground">-</span>}</dd>
    </div>
  );
}

/** One contact: details, WhatsApp status and the confirmed tick, opt-outs (add/remove here) and latest messages. */
export function ContactDetailPage() {
  const { id = "" } = useParams();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [editing, setEditing] = useState(false);
  const [addingOptOut, setAddingOptOut] = useState(false);
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);

  const detail = useQuery({
    queryKey: ["contact", id],
    queryFn: async () => unwrap(await api.contacts[":id"].$get({ param: { id } })),
  });
  const apps = useQuery({ queryKey: ["apps"], queryFn: async () => unwrap(await api.apps.$get()) });
  const appName = (appId: string | null) => (appId ? apps.data?.items.find((a) => a.id === appId)?.name : undefined);

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["contact"] });
    void qc.invalidateQueries({ queryKey: ["contacts"] });
  };
  const setConfirmed = useMutation({
    mutationFn: async (confirmed: boolean) => unwrap(await api.contacts[":id"].$patch({ param: { id }, json: { whatsapp_confirmed: confirmed } })),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: async () => unwrap(await api.contacts[":id"].$delete({ param: { id } })),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["contacts"] });
      void qc.invalidateQueries({ queryKey: ["messages"] });
      navigate("/contacts", { replace: true });
    },
  });
  const removeOptOut = useMutation({
    mutationFn: async (optOutId: string) => unwrap(await api["opt-outs"][":id"].$delete({ param: { id: optOutId } })),
    onSuccess: () => {
      refresh();
      void qc.invalidateQueries({ queryKey: ["opt-outs"] });
    },
  });

  const c = detail.data;
  if (detail.error) {
    return (
      <>
        <Alert variant="destructive">
          <AlertDescription>{detail.error.message}</AlertDescription>
        </Alert>
        <Button variant="outline" size="sm" className="self-start" nativeButton={false} render={<Link to="/contacts" />}>
          <ArrowLeftIcon />
          All contacts
        </Button>
      </>
    );
  }
  if (!c) {
    return (
      <div className="flex flex-col gap-3">
        <Skeleton className="h-10 w-64" />
        <div className="grid gap-3 lg:grid-cols-3">
          <Skeleton className="h-48" />
          <Skeleton className="h-48 lg:col-span-2" />
        </div>
      </div>
    );
  }

  const label = contactLabel(c);
  const askDelete = () =>
    setConfirm({
      title: `Delete ${label}?`,
      description:
        "The contact's details go. Its opt-outs stay, as they belong to the number and address." +
        (c.whatsapp_confirmed ? " WhatsApp confirmed goes too, so the number gets backup SMS again." : ""),
      action: "Delete",
      destructive: true,
      onConfirm: () => remove.mutate(),
    });
  const toggleConfirmed = () => {
    const confirmed = !c.whatsapp_confirmed;
    setConfirm(
      confirmed
        ? {
            title: `Mark ${c.phone} as WhatsApp confirmed?`,
            description:
              "Only if you know this person gets WhatsApp messages although their phone sends no delivery receipts. " +
              "WhatsApp messages to this number then get no backup SMS, also those waiting now. A failed WhatsApp send still goes by SMS.",
            action: "Mark confirmed",
            onConfirm: () => setConfirmed.mutate(true),
          }
        : {
            title: `Remove WhatsApp confirmed from ${c.phone}?`,
            description: "Messages to this number get a backup SMS again when no WhatsApp delivery receipt arrives in time.",
            action: "Remove",
            destructive: true,
            onConfirm: () => setConfirmed.mutate(false),
          },
    );
  };
  const askRemoveOptOut = (o: OptOut) =>
    setConfirm({
      title: `Remove this opt-out?`,
      description: `${o.app ? (appName(o.app) ?? o.app) : "Every app"} may message ${o.value} on ${channelLabel(o)} again.`,
      action: "Remove",
      destructive: true,
      onConfirm: () => removeOptOut.mutate(o.id),
    });

  const error = setConfirmed.error ?? remove.error ?? removeOptOut.error;
  const both = Boolean(c.phone && c.email);

  return (
    <>
      <PageHeader
        title={label}
        description={c.organisation ?? (c.name ? undefined : "No name yet: edit to add one.")}
        actions={
          <>
            <Button variant="outline" size="sm" nativeButton={false} render={<Link to="/contacts" />}>
              <ArrowLeftIcon />
              All contacts
            </Button>
            <Button variant="outline" size="sm" onClick={() => setEditing(true)}>
              <PencilIcon />
              Edit
            </Button>
            <Button variant="destructive" size="sm" onClick={askDelete}>
              <Trash2Icon />
              Delete
            </Button>
          </>
        }
      />

      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error.message}</AlertDescription>
        </Alert>
      )}

      <div className="grid grid-cols-1 items-start gap-3 lg:grid-cols-3 lg:gap-4">
        <div className="flex min-w-0 flex-col gap-3 lg:gap-4">
          <Card size="sm">
            <CardHeader>
              <CardTitle>Details</CardTitle>
            </CardHeader>
            <CardContent>
              <dl className="grid grid-cols-1 gap-2 sm:grid-cols-2 sm:gap-3 lg:grid-cols-1">
                <Field label="Phone">{c.phone}</Field>
                <Field label="Email">{c.email}</Field>
                <Field label="Organisation">{c.organisation}</Field>
                <Field label="Entra object id">{c.entra_oid && <code className="text-xs break-all">{c.entra_oid}</code>}</Field>
                <Field label="Added">
                  <RelativeTime iso={c.created_at} />
                  {c.created_by && <span className="text-muted-foreground"> by {c.created_by}</span>}
                </Field>
                {c.notes && (
                  <div className="sm:col-span-2 lg:col-span-1">
                    <Field label="Notes">
                      <span className="whitespace-pre-wrap">{c.notes}</span>
                    </Field>
                  </div>
                )}
              </dl>
            </CardContent>
          </Card>

          {c.phone && (
            <Card size="sm">
              <CardHeader>
                <CardTitle>WhatsApp</CardTitle>
                <CardDescription>
                  {c.whatsapp ? (
                    <>
                      {c.whatsapp.on_whatsapp ? "On WhatsApp" : "Not on WhatsApp"}, checked <RelativeTime iso={c.whatsapp.checked_at} />
                    </>
                  ) : (
                    "Not looked up yet (happens on the first auto-routed message)."
                  )}
                </CardDescription>
              </CardHeader>
              <CardContent className="flex flex-col gap-1">
                <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm lg:min-h-8">
                  <Checkbox
                    checked={c.whatsapp_confirmed}
                    disabled={setConfirmed.isPending}
                    onCheckedChange={toggleConfirmed}
                    aria-label={`WhatsApp confirmed for ${c.phone}`}
                  />
                  WhatsApp confirmed
                </label>
                <p className="text-xs text-muted-foreground">
                  {c.whatsapp_confirmed_at ? (
                    <>
                      {c.whatsapp_confirmed ? "Ticked" : "Unticked"} by {c.whatsapp_confirmed_by ?? "unknown"}, <RelativeTime iso={c.whatsapp_confirmed_at} />.{" "}
                    </>
                  ) : null}
                  Tick it for a phone that gets WhatsApp but sends no receipts: it then gets no backup SMS.
                </p>
              </CardContent>
            </Card>
          )}

          {c.entra_oid ? <PushDevicesCard contactId={c.id} name={c.name ?? "this person"} /> : <NoPersonCard onEdit={() => setEditing(true)} />}
        </div>

        <div className="flex min-w-0 flex-col gap-3 lg:col-span-2 lg:gap-4">
          <Card size="sm">
            <CardHeader>
              <CardTitle>Opt-outs</CardTitle>
              <CardDescription>Apps and channels that must not message {c.name ? c.name : "them"}.</CardDescription>
              <CardAction>
                <Button variant="outline" size="sm" onClick={() => setAddingOptOut(true)}>
                  <PlusIcon />
                  Add
                </Button>
              </CardAction>
            </CardHeader>
            <CardContent>
              {c.opt_outs.length === 0 ? (
                <p className="flex items-center gap-2 text-sm text-muted-foreground">
                  <ShieldOffIcon className="size-4 shrink-0" />
                  None: every app can message them.
                </p>
              ) : (
                <ul className="flex flex-col divide-y">
                  {c.opt_outs.map((o) => (
                    <li key={o.id} className="flex items-center justify-between gap-2 py-1.5 first:pt-0 last:pb-0">
                      <div className="flex min-w-0 flex-col gap-1">
                        <div className="flex flex-wrap items-center gap-1.5 text-xs">
                          <OptOutScope app={o.app} name={appName(o.app)} />
                          <Badge variant="outline">{channelLabel(o)}</Badge>
                          {both && <span className="truncate text-muted-foreground">{o.value}</span>}
                        </div>
                        <span className="line-clamp-2 text-xs text-muted-foreground">
                          {o.reason ? `${o.reason} · ` : ""}
                          {o.source === "app" ? "by the app" : "by an admin"}, <RelativeTime iso={o.created_at} />
                        </span>
                      </div>
                      <Button variant="ghost" size="sm" className="shrink-0" onClick={() => askRemoveOptOut(o)} disabled={removeOptOut.isPending}>
                        Remove
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>

          {c.entra_oid && <InboxCard contactId={c.id} name={c.name ?? "this person"} />}

          <Card size="sm">
            <CardHeader>
              <CardTitle>Latest messages</CardTitle>
              <CardAction>
                <Button
                  variant="outline"
                  size="sm"
                  nativeButton={false}
                  render={<Link to={`/messages?q=${encodeURIComponent(c.email ?? c.phone ?? "")}`} />}
                >
                  All
                </Button>
              </CardAction>
            </CardHeader>
            <CardContent>
              {c.recent_messages.length === 0 ? (
                <Empty className="border-0 p-2">
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      <InboxIcon />
                    </EmptyMedia>
                    <EmptyTitle>No messages yet</EmptyTitle>
                    <EmptyDescription>Messages to this number, address or Entra object id show up here.</EmptyDescription>
                  </EmptyHeader>
                </Empty>
              ) : (
                <ul className="-mx-2 flex flex-col">
                  {c.recent_messages.map((m) => (
                    <li key={m.id}>
                      <Link
                        to={`/messages/${m.id}`}
                        className="flex min-h-11 items-center justify-between gap-3 rounded-md px-2 py-1.5 hover:bg-muted/50 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
                      >
                        <div className="flex min-w-0 flex-col gap-0.5">
                          <span
                            className={`truncate ${THAANA.test(messageTitle(m)) ? "text-lg leading-7" : "text-sm"}`}
                            dir="auto"
                            lang={THAANA.test(messageTitle(m)) ? "dv" : undefined}
                          >
                            {messageTitle(m)}
                          </span>
                          <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                            <span>{m.app}</span>
                            <RelativeTime iso={m.created_at} />
                            {m.channels.map((ch) => (
                              <ChannelStatus key={ch.delivery_id} channel={ch.channel} status={ch.status} />
                            ))}
                          </span>
                        </div>
                        <StatusBadge status={m.status} />
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>
        </div>
      </div>

      {editing && <ContactFormDialog contact={c} onClose={() => setEditing(false)} />}
      {addingOptOut && (
        <AddOptOutDialog apps={apps.data?.items ?? []} defaultApp="" recipient={{ phone: c.phone, email: c.email }} onClose={() => setAddingOptOut(false)} />
      )}
      <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} />
    </>
  );
}
