import { useMutation, useQuery } from "@tanstack/react-query";
import { ArrowLeftIcon, ChevronDown, Download, UserPlusIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Link, useParams } from "react-router";
import { ContactFormDialog } from "@/components/contact-form-dialog";
import { PageHeader } from "@/components/page-header";
import { CHANNEL_LABEL, StatusBadge } from "@/components/status-badge";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { api, downloadAttachment, unwrap, type DeliveryDetail, type MessageDetail } from "@/lib/api";
import { fmtBytes, fmtDuration, fmtMoney, fmtTime, secondsBetween } from "@/lib/format";
import { stickyColPage } from "@/lib/responsive";

type Event = MessageDetail["events"][number];

/** One line describing a status-history event. */
function describeEvent(e: Event): string {
  const d = (e.detail ?? {}) as Record<string, unknown>;
  if (d.fallback_for) return "SMS fallback triggered";
  if (d.fallback === "sms") return "Handed over to SMS";
  if (d.sms_fallback === "skipped" && d.reason === "whatsapp_confirmed") return "Backup SMS skipped: number marked WhatsApp confirmed";
  const parts = [
    typeof d.reason === "string" ? d.reason.replaceAll("_", " ") : null,
    typeof d.error === "string" ? d.error : null,
    d.error && typeof d.error === "object" ? String((d.error as { reason?: unknown }).reason ?? "") : null,
    d.source === "webhook" ? "provider callback" : null,
  ].filter(Boolean);
  return parts.join(" · ");
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5">
      <span className="text-xs text-muted-foreground">{label}</span>
      <span className="break-all">{children ?? "-"}</span>
    </div>
  );
}

function Json({ value }: { value: unknown }) {
  return <pre className="max-h-96 max-w-full overflow-auto rounded-lg bg-muted p-3 text-xs">{JSON.stringify(value, null, 2)}</pre>;
}

function JsonPanel({ title, value }: { title: string; value: unknown }) {
  return (
    <Collapsible>
      <CollapsibleTrigger render={<Button variant="ghost" size="sm" />}>
        <ChevronDown />
        {title}
      </CollapsibleTrigger>
      <CollapsibleContent>
        <Json value={value} />
      </CollapsibleContent>
    </Collapsible>
  );
}

/** The body as sent. Thaana runs right to left and is set a little larger, like the email layout does. */
function Body({ text, lang }: { text: string; lang: string }) {
  const dv = lang === "dv";
  return (
    <div
      dir={dv ? "rtl" : "auto"}
      lang={lang}
      className={`rounded-lg bg-muted p-4 leading-relaxed whitespace-pre-wrap ${dv ? "text-lg" : "text-sm"}`}
    >
      {text}
    </div>
  );
}

function SentContentView({ d, lang }: { d: DeliveryDetail; lang: string }) {
  const c = d.content;
  if (!c) {
    return (
      <p className="text-sm text-muted-foreground">
        {d.status === "pending" || d.status === "skipped" || d.status === "cancelled"
          ? "Nothing was sent on this channel."
          : "No copy of the content was recorded (sent before content capture was added)."}
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      <div className="grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-4">
        {d.channel === "push" ? (
          <Field label="To (person, every device)">
            <code className="text-xs">{c.to}</code>
          </Field>
        ) : (
          <>
            <Field label="From">{c.from_name ? `${c.from_name} <${c.from}>` : (c.from ?? "default")}</Field>
            <Field label="To">{c.to}</Field>
          </>
        )}
        {d.channel === "email" && <Field label="Reply-To">{c.reply_to}</Field>}
        {d.channel === "email" && <Field label="Subject">{c.subject}</Field>}
        {d.channel === "push" && <Field label="Title">{c.subject}</Field>}
      </div>
      {c.redacted ? (
        <Alert>
          <AlertTitle>Content not kept</AlertTitle>
          <AlertDescription>
            The body was redacted (MESSAGE_CONTENT_REDACT or past MESSAGE_CONTENT_RETENTION_DAYS). Recipients, senders and
            statuses are kept.
          </AlertDescription>
        </Alert>
      ) : d.channel === "email" && c.html ? (
        <Tabs defaultValue="html">
          <TabsList>
            <TabsTrigger value="html">HTML</TabsTrigger>
            <TabsTrigger value="text">Plain text</TabsTrigger>
          </TabsList>
          <TabsContent value="html">
            {/* Empty sandbox: no scripts, forms, plugins or same-origin access for the email's HTML. */}
            <iframe
              title={`Email to ${c.to}`}
              sandbox=""
              referrerPolicy="no-referrer"
              srcDoc={c.html}
              className="h-[65svh] w-full max-w-full rounded-lg border bg-white md:h-[32rem]"
            />
          </TabsContent>
          <TabsContent value="text">{c.text && <Body text={c.text} lang={lang} />}</TabsContent>
        </Tabs>
      ) : (
        <>
          {c.text && <Body text={c.text} lang={lang} />}
          {c.whatsapp_template && (
            <div className="text-sm text-muted-foreground">
              Sent as approved template <code>{c.whatsapp_template.name}</code> ({c.whatsapp_template.language}) with
              parameters: {c.whatsapp_template.params.map((p) => JSON.stringify(p)).join(", ") || "none"}
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** "MVR 0.40 (estimated, 2 × 0.20)" or "USD 0.00035 ≈ MVR 0.01 (estimated)". */
function costLabel(d: DeliveryDetail): string | null {
  const c = d.cost;
  if (!c) return null;
  const native = fmtMoney(c.amount, c.currency, { precise: true });
  const shown = c.display_currency && c.display_currency !== c.currency && c.display_amount !== null ? ` ≈ ${fmtMoney(c.display_amount, c.display_currency, { precise: true })}` : "";
  const detail = c.detail as { free_tier?: boolean; category?: string };
  const notes = [c.source === "provider" ? "reported by provider" : "estimated", detail.free_tier ? "free tier" : null, detail.category ?? null].filter(Boolean);
  return `${native}${shown} (${notes.join(", ")})`;
}

/** Push fan-out result per device, from the recorded response: "2 sent · 1 gone (removed)". */
function pushDevicesSummary(d: DeliveryDetail): string | null {
  const devices = (d.provider_response as { devices?: Array<{ status?: string }> } | null)?.devices;
  if (d.channel !== "push" || !Array.isArray(devices)) return null;
  if (devices.length === 0) return "No devices";
  const n = (s: string) => devices.filter((x) => x.status === s).length;
  return [n("sent") && `${n("sent")} sent`, n("gone") && `${n("gone")} gone (removed)`, n("failed") && `${n("failed")} failed`].filter(Boolean).join(" · ");
}

function DeliveryCard({ d, all }: { d: DeliveryDetail; all: DeliveryDetail[] }) {
  const replaced = d.superseded_by ? all.find((x) => x.id === d.superseded_by) : null;
  const devices = pushDevicesSummary(d);
  return (
    <Card size="sm">
      <CardHeader>
        <CardTitle>{CHANNEL_LABEL[d.channel] ?? d.channel}</CardTitle>
        <CardDescription>{d.provider ?? "no provider yet"}</CardDescription>
        <CardAction>
          <StatusBadge status={d.display_status} />
        </CardAction>
      </CardHeader>
      <CardContent className="grid grid-cols-2 gap-3 text-sm">
        <Field label="Sent">{fmtTime(d.sent_at)}</Field>
        <Field label="Delivered">{fmtTime(d.delivered_at)}</Field>
        <Field label="Time to deliver">{fmtDuration(secondsBetween(d.created_at, d.delivered_at))}</Field>
        <Field label="Attempts">{d.attempts}</Field>
        <Field label="Cost">{costLabel(d)}</Field>
        {d.channel === "push" ? (
          <Field label="Devices">{devices}</Field>
        ) : (
          <Field label={d.channel === "sms" ? "Segments" : d.channel === "email" ? "Emails" : "Billed messages"}>{d.cost ? d.cost.units : null}</Field>
        )}
        <div className="col-span-2">
          <Field label="Provider message id">
            <code>{d.provider_message_id ?? "-"}</code>
          </Field>
        </div>
        {(d.reason || d.error) && (
          <div className="col-span-2">
            <Field label={d.error ? "Error" : "Reason"}>
              {d.error ? `${d.error_code ? `${d.error_code}: ` : ""}${d.error}` : d.reason?.replaceAll("_", " ")}
            </Field>
          </div>
        )}
        {replaced && (
          <div className="col-span-2 text-muted-foreground">
            SMS fallback took over ({replaced.display_status}).
          </div>
        )}
        {d.fallback_for && <div className="col-span-2 text-muted-foreground">Fallback for the WhatsApp delivery.</div>}
      </CardContent>
    </Card>
  );
}

/** Everything about one message: deliveries, the content as sent, the status timeline and request metadata. */
export function MessageDetailPage() {
  const { id = "" } = useParams();
  const detail = useQuery({
    queryKey: ["message", id],
    queryFn: async () => unwrap(await api.messages[":id"].$get({ param: { id } })),
    refetchInterval: (q) => (q.state.data && ["queued", "sending", "sent"].includes(q.state.data.status) ? 10_000 : false),
  });
  const download = useMutation({
    mutationFn: async (a: { id: string; filename: string }) => downloadAttachment(id, a),
  });
  const [addingContact, setAddingContact] = useState(false);
  const m = detail.data;

  if (detail.error) {
    return (
      <Alert variant="destructive">
        <AlertDescription>{detail.error.message}</AlertDescription>
      </Alert>
    );
  }
  if (!m) return <Skeleton className="h-64 w-full" />;

  const sent = m.deliveries.filter((d) => d.status !== "skipped" && d.status !== "cancelled");
  // Dhivehi (Thaana) content is shown right to left, a little larger.
  const lang = /\p{Script=Thaana}/u.test(m.content?.text ?? "") ? "dv" : "en";

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={
          <span className="flex flex-wrap items-center gap-2">
            {m.content?.subject ?? (m.content ? m.content.text.slice(0, 80) : "(redacted)")}
            <StatusBadge status={m.status} />
          </span>
        }
        description={
          <span className="break-all">
            <code>{m.id}</code> · {fmtTime(m.created_at)}
          </span>
        }
        actions={
          <Button variant="outline" size="sm" nativeButton={false} render={<Link to="/messages" />}>
            <ArrowLeftIcon />
            All messages
          </Button>
        }
      />

      <Card>
        <CardContent className="grid gap-4 text-sm sm:grid-cols-2 lg:grid-cols-4">
          <Field label="Contact">
            {m.contact ? (
              <Link to={`/contacts/${m.contact.id}`} className="underline underline-offset-4" title="Open the contact">
                {m.contact.name ?? "Unnamed contact"}
              </Link>
            ) : (
              <Button variant="link" size="sm" className="h-auto p-0" onClick={() => setAddingContact(true)}>
                <UserPlusIcon />
                Add to contacts
              </Button>
            )}
          </Field>
          <Field label="To (email)">{m.to_email}</Field>
          <Field label="To (phone)">{m.to_phone}</Field>
          {m.to_user && (
            <Field label="To (person, to.user)">
              <code className="text-xs" title="Entra object id">
                {m.to_user}
              </code>
            </Field>
          )}
          <Field label="App">{m.app}</Field>
          <Field label="Channels requested">
            {m.requested_channels === "auto" ? `auto${m.sms_fallback ? " (SMS fallback on)" : ""}` : m.requested_channels.join(", ")}
          </Field>
          <Field label="Idempotency key">{m.idempotency_key}</Field>
          <Field label="Sent with">
            {m.api_key
              ? `API key ${m.api_key.name} (${m.api_key.prefix}…)`
              : m.admin_token
                ? `MCP, admin token ${m.admin_token.name} (${m.admin_token.prefix}…)`
                : "not recorded"}
          </Field>
          <Field label="Senders">
            {[m.senders.email?.address, m.senders.sms, m.senders.whatsapp].filter(Boolean).join(", ") || "global defaults"}
          </Field>
          <Field label="Last update">{fmtTime(m.updated_at)}</Field>
        </CardContent>
      </Card>

      <section className="flex flex-col gap-3">
        <h2 className="font-medium">Deliveries</h2>
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {m.deliveries.map((d) => (
            <DeliveryCard key={d.id} d={d} all={m.deliveries} />
          ))}
        </div>
      </section>

      {sent.length > 0 && (
        <section className="flex flex-col gap-3">
          <h2 className="font-medium">Content as sent</h2>
          <Tabs defaultValue={sent[0]!.id}>
            <TabsList className="max-w-full justify-start overflow-x-auto">
              {sent.map((d) => (
                <TabsTrigger key={d.id} value={d.id}>
                  {CHANNEL_LABEL[d.channel] ?? d.channel}
                  {d.fallback_for ? " (fallback)" : ""}
                </TabsTrigger>
              ))}
            </TabsList>
            {sent.map((d) => (
              <TabsContent key={d.id} value={d.id}>
                <SentContentView d={d} lang={lang} />
              </TabsContent>
            ))}
          </Tabs>
        </section>
      )}

      <section className="flex flex-col gap-3">
        <h2 className="font-medium">Timeline</h2>
        {/* Phones: one entry per event, detail under the status. */}
        <ol className="flex flex-col divide-y md:hidden">
          {m.events.map((e) => (
            <li key={e.id} className="flex flex-col gap-1 py-2">
              <div className="flex flex-wrap items-center gap-2">
                <StatusBadge status={e.status === "pending" ? "queued" : e.status} />
                <span className="font-medium">{e.channel ? (CHANNEL_LABEL[e.channel] ?? e.channel) : "Message"}</span>
                <span className="ml-auto text-xs text-muted-foreground">{fmtTime(e.at)}</span>
              </div>
              {describeEvent(e) && <p className="text-sm wrap-anywhere text-muted-foreground">{describeEvent(e)}</p>}
            </li>
          ))}
        </ol>
        <Table className="max-md:hidden">
          <TableHeader>
            <TableRow>
              <TableHead>Time</TableHead>
              <TableHead>Channel</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Detail</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {m.events.map((e) => (
              <TableRow key={e.id}>
                <TableCell>{fmtTime(e.at)}</TableCell>
                <TableCell>{e.channel ? (CHANNEL_LABEL[e.channel] ?? e.channel) : "-"}</TableCell>
                <TableCell>
                  <StatusBadge status={e.status === "pending" ? "queued" : e.status} />
                </TableCell>
                <TableCell className="whitespace-normal">{describeEvent(e) || "-"}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </section>

      {m.attachments.length > 0 && (
        <section className="flex flex-col gap-3">
          <h2 className="font-medium">Attachments</h2>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className={stickyColPage}>File</TableHead>
                <TableHead>Type</TableHead>
                <TableHead>Size</TableHead>
                <TableHead>SHA-256</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {m.attachments.map((a) => (
                <TableRow key={a.id}>
                  <TableCell className={stickyColPage}>{a.filename}</TableCell>
                  <TableCell>{a.content_type}</TableCell>
                  <TableCell>{fmtBytes(a.size)}</TableCell>
                  <TableCell className="font-mono">{a.sha256.slice(0, 16)}…</TableCell>
                  <TableCell className="text-right">
                    {a.available ? (
                      <Button variant="outline" size="sm" disabled={download.isPending} onClick={() => download.mutate(a)}>
                        <Download />
                        Download
                      </Button>
                    ) : (
                      <span className="text-muted-foreground">Deleted (retention)</span>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {download.error && (
            <Alert variant="destructive">
              <AlertDescription>{download.error.message}</AlertDescription>
            </Alert>
          )}
        </section>
      )}

      <Separator />

      <section className="flex flex-col gap-1">
        <h2 className="font-medium">Raw data</h2>
        {m.redacted ? (
          <p className="text-sm text-muted-foreground">The content was redacted.</p>
        ) : (
          <JsonPanel title="Content (as the app sent it)" value={m.content} />
        )}
        <JsonPanel
          title="Provider ids and responses"
          value={m.deliveries.map((d) => ({
            delivery: d.id,
            channel: d.channel,
            provider: d.provider,
            provider_message_id: d.provider_message_id,
            response: d.provider_response,
          }))}
        />
        <JsonPanel title="Status history" value={m.events} />
        <JsonPanel title="Senders" value={m.senders} />
      </section>

      <Link to={`/messages?q=${encodeURIComponent(m.to_email ?? m.to_phone ?? m.to_user ?? "")}`} className={buttonVariants({ variant: "outline", size: "sm" }) + " self-start"}>
        Other messages to this recipient
      </Link>
      {addingContact && <ContactFormDialog initial={{ phone: m.to_phone, email: m.to_email, entra_oid: m.to_user }} onClose={() => setAddingContact(false)} />}
    </div>
  );
}
