import { smsInfo } from "@relayboss/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ResponsiveDialog, ResponsiveDialogFooter } from "@/components/responsive-dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { api, unwrap, type TemplateItem } from "@/lib/api";
import { cardActionStack, cardHeaderStack, pageIntro } from "@/lib/responsive";
import { TemplatePreviewDialog } from "@/pages/TemplatePreview";

type Channel = "whatsapp" | "sms" | "email";
type Lang = "dv" | "en";
type Variant = TemplateItem["variants"][number];

interface Draft {
  channel: Channel;
  lang: Lang;
  subject: string;
  body: string;
  html: string;
  metaTemplateName: string;
  metaLanguage: string;
  metaParams: string;
}

const emptyDraft: Draft = {
  channel: "whatsapp",
  lang: "en",
  subject: "",
  body: "",
  html: "",
  metaTemplateName: "",
  metaLanguage: "",
  metaParams: "",
};

function draftFrom(v: Variant): Draft {
  return {
    channel: v.channel,
    lang: v.lang,
    subject: v.subject ?? "",
    body: v.body,
    html: v.html ?? "",
    metaTemplateName: v.metaTemplateName ?? "",
    metaLanguage: v.metaLanguage ?? "",
    metaParams: (v.metaParams ?? []).join(", "),
  };
}

export function TemplatesPage() {
  const qc = useQueryClient();
  const list = useQuery({ queryKey: ["templates"], queryFn: async () => unwrap(await api.templates.$get()) });
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<{ templateId: string; templateKey: string; draft: Draft } | null>(null);
  const [previewing, setPreviewing] = useState<TemplateItem | null>(null);
  const [pinning, setPinning] = useState<TemplateItem | null>(null);

  const remove = useMutation({
    mutationFn: async (v: { templateId: string; variantId: string }) =>
      unwrap(await api.templates[":id"].variants[":variantId"].$delete({ param: { id: v.templateId, variantId: v.variantId } })),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["templates"] }),
  });

  return (
    <div className="flex flex-col gap-4">
      <div className={pageIntro}>
        <p className="text-muted-foreground">
          Each template has WhatsApp, SMS and email variants in Dhivehi and English. Use {"{{name}}"} for variables.
        </p>
        <Button onClick={() => setCreating(true)}>New template</Button>
      </div>

      {list.error && (
        <Alert variant="destructive">
          <AlertDescription>{list.error.message}</AlertDescription>
        </Alert>
      )}

      {list.data?.items.map((t) => (
        <Card key={t.id}>
          <CardHeader className={cardHeaderStack}>
            <CardTitle className="wrap-anywhere">{t.key}</CardTitle>
            <CardDescription className="wrap-anywhere">
              {t.description || "No description"}
              {(t.emailSender || t.smsSender) && ` · sends as ${[t.emailSender, t.smsSender].filter(Boolean).join(", ")}`}
            </CardDescription>
            <CardAction className={cardActionStack}>
              <Button variant="outline" size="sm" disabled={t.variants.length === 0} onClick={() => setPreviewing(t)}>
                Preview
              </Button>
              <Button variant="outline" size="sm" onClick={() => setPinning(t)}>
                Senders
              </Button>
              <Button variant="outline" size="sm" onClick={() => setEditing({ templateId: t.id, templateKey: t.key, draft: emptyDraft })}>
                Add variant
              </Button>
            </CardAction>
          </CardHeader>
          <CardContent>
            {/* Phones and tablets: each variant stacked, with the body wrapped instead of truncated. */}
            <ul className="flex flex-col divide-y lg:hidden">
              {t.variants.map((v) => (
                <li key={v.id} className="flex flex-col gap-2 py-3 first:pt-0 last:pb-0">
                  <div className="flex flex-wrap items-center gap-1">
                    <Badge>{v.channel}</Badge>
                    <Badge variant="secondary">{v.lang}</Badge>
                    {v.sms && (
                      <Badge variant="secondary">
                        {v.sms.encoding} · {v.sms.segments} SMS
                      </Badge>
                    )}
                  </div>
                  <p
                    dir={v.lang === "dv" ? "rtl" : "ltr"}
                    lang={v.lang}
                    className={`line-clamp-4 whitespace-pre-wrap wrap-anywhere ${v.lang === "dv" ? "text-base" : ""}`}
                  >
                    {v.subject ? `${v.subject} — ` : ""}
                    {v.body}
                  </p>
                  {v.variables.length > 0 && (
                    <div className="flex flex-wrap gap-1">
                      {v.variables.map((name) => (
                        <Badge key={name} variant="outline">
                          {name}
                        </Badge>
                      ))}
                    </div>
                  )}
                  <div className="flex gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setEditing({ templateId: t.id, templateKey: t.key, draft: draftFrom(v) })}
                    >
                      Edit
                    </Button>
                    <Button variant="ghost" size="sm" onClick={() => remove.mutate({ templateId: t.id, variantId: v.id })}>
                      Delete
                    </Button>
                  </div>
                </li>
              ))}
              {t.variants.length === 0 && <li className="text-muted-foreground">No variants yet.</li>}
            </ul>
            <Table className="max-lg:hidden">
              <TableHeader>
                <TableRow>
                  <TableHead>Channel</TableHead>
                  <TableHead>Language</TableHead>
                  <TableHead>Body</TableHead>
                  <TableHead>Variables</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {t.variants.map((v) => (
                  <TableRow key={v.id}>
                    <TableCell>{v.channel}</TableCell>
                    <TableCell>{v.lang}</TableCell>
                    <TableCell dir={v.lang === "dv" ? "rtl" : "ltr"} lang={v.lang} className="max-w-md truncate">
                      {v.subject ? `${v.subject} — ` : ""}
                      {v.body}
                    </TableCell>
                    <TableCell>
                      <div className="flex flex-wrap gap-1">
                        {v.variables.map((name) => (
                          <Badge key={name} variant="outline">
                            {name}
                          </Badge>
                        ))}
                        {v.sms && (
                          <Badge variant="secondary">
                            {v.sms.encoding} · {v.sms.segments} SMS
                          </Badge>
                        )}
                      </div>
                    </TableCell>
                    <TableCell className="text-right">
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setEditing({ templateId: t.id, templateKey: t.key, draft: draftFrom(v) })}
                      >
                        Edit
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => remove.mutate({ templateId: t.id, variantId: v.id })}
                      >
                        Delete
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
                {t.variants.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={5}>No variants yet.</TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      ))}

      <NewTemplateDialog open={creating} onClose={() => setCreating(false)} />
      {editing && <VariantDialog {...editing} onClose={() => setEditing(null)} />}
      {previewing && <TemplatePreviewDialog template={previewing} onClose={() => setPreviewing(null)} />}
      {pinning && <TemplateSendersDialog template={pinning} onClose={() => setPinning(null)} />}
    </div>
  );
}

/** Pin a template to one of its app's senders (used when the sending app has that sender). */
function TemplateSendersDialog({ template, onClose }: { template: TemplateItem; onClose: () => void }) {
  const qc = useQueryClient();
  const apps = useQuery({ queryKey: ["apps"], queryFn: async () => unwrap(await api.apps.$get()) });
  const senders = apps.data?.items.find((a) => a.id === template.appId)?.senders ?? [];
  const [emailSender, setEmailSender] = useState(template.emailSender ?? "");
  const [smsSender, setSmsSender] = useState(template.smsSender ?? "");
  const save = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.templates[":id"].$patch({
          param: { id: template.id },
          json: { emailSender: emailSender || null, smsSender: smsSender || null },
        }),
      ),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["templates"] });
      onClose();
    },
  });

  return (
    <ResponsiveDialog open onClose={onClose} title={`Senders for ${template.key}`}>
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
        >
          <div className="flex flex-col gap-2">
            <Label htmlFor="pin-email">Email from</Label>
            <NativeSelect id="pin-email" value={emailSender} onChange={(e) => setEmailSender(e.target.value)}>
              <NativeSelectOption value="">App default</NativeSelectOption>
              {senders
                .filter((s) => s.channel === "email")
                .map((s) => (
                  <NativeSelectOption key={s.id} value={s.value}>
                    {s.displayName ? `${s.displayName} <${s.value}>` : s.value}
                  </NativeSelectOption>
                ))}
            </NativeSelect>
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="pin-sms">SMS sender ID</Label>
            <NativeSelect id="pin-sms" value={smsSender} onChange={(e) => setSmsSender(e.target.value)}>
              <NativeSelectOption value="">App default</NativeSelectOption>
              {senders
                .filter((s) => s.channel === "sms")
                .map((s) => (
                  <NativeSelectOption key={s.id} value={s.value}>
                    {s.value}
                  </NativeSelectOption>
                ))}
            </NativeSelect>
          </div>
          {save.error && (
            <Alert variant="destructive">
              <AlertDescription>{save.error.message}</AlertDescription>
            </Alert>
          )}
          <ResponsiveDialogFooter>
            <Button type="submit" disabled={save.isPending}>
              Save
            </Button>
          </ResponsiveDialogFooter>
        </form>
    </ResponsiveDialog>
  );
}

function NewTemplateDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const [key, setKey] = useState("");
  const [description, setDescription] = useState("");
  const create = useMutation({
    mutationFn: async () => unwrap(await api.templates.$post({ json: { key, description } })),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["templates"] });
      setKey("");
      setDescription("");
      onClose();
    },
  });

  return (
    <ResponsiveDialog open={open} onClose={onClose} title="New template">
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            create.mutate();
          }}
        >
          <div className="flex flex-col gap-2">
            <Label htmlFor="tpl-key">Key</Label>
            <Input id="tpl-key" placeholder="app.message_type" value={key} onChange={(e) => setKey(e.target.value)} />
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="tpl-desc">Description</Label>
            <Input id="tpl-desc" value={description} onChange={(e) => setDescription(e.target.value)} />
          </div>
          {create.error && (
            <Alert variant="destructive">
              <AlertDescription>{create.error.message}</AlertDescription>
            </Alert>
          )}
          <ResponsiveDialogFooter>
            <Button type="submit" disabled={create.isPending}>
              Create
            </Button>
          </ResponsiveDialogFooter>
        </form>
    </ResponsiveDialog>
  );
}

function VariantDialog({
  templateId,
  templateKey,
  draft: initial,
  onClose,
}: {
  templateId: string;
  templateKey: string;
  draft: Draft;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [d, setD] = useState<Draft>(initial);
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setD((prev) => ({ ...prev, [k]: v }));
  const dir = d.lang === "dv" ? "rtl" : "ltr";
  const sms = d.channel === "sms" ? smsInfo(d.body) : null;

  const save = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.templates[":id"].variants.$put({
          param: { id: templateId },
          json: {
            channel: d.channel,
            lang: d.lang,
            body: d.body,
            subject: d.channel === "email" ? d.subject : null,
            html: d.channel === "email" && d.html ? d.html : null,
            metaTemplateName: d.channel === "whatsapp" && d.metaTemplateName ? d.metaTemplateName : null,
            metaLanguage: d.channel === "whatsapp" && d.metaLanguage ? d.metaLanguage : null,
            metaParams:
              d.channel === "whatsapp" && d.metaParams
                ? d.metaParams
                    .split(",")
                    .map((s) => s.trim())
                    .filter(Boolean)
                : null,
          },
        }),
      ),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["templates"] });
      onClose();
    },
  });

  return (
    <ResponsiveDialog open onClose={onClose} title={templateKey} className="sm:max-w-2xl">
        <form
          className="flex flex-col gap-4 md:max-h-[70vh] md:overflow-auto"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
        >
          <div className="grid grid-cols-2 gap-4 sm:flex">
            <div className="flex flex-col gap-2">
              <Label htmlFor="v-channel">Channel</Label>
              <NativeSelect id="v-channel" className="max-sm:w-full" value={d.channel} onChange={(e) => set("channel", e.target.value as Channel)}>
                <NativeSelectOption value="whatsapp">WhatsApp</NativeSelectOption>
                <NativeSelectOption value="sms">SMS</NativeSelectOption>
                <NativeSelectOption value="email">Email</NativeSelectOption>
              </NativeSelect>
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="v-lang">Language</Label>
              <NativeSelect id="v-lang" className="max-sm:w-full" value={d.lang} onChange={(e) => set("lang", e.target.value as Lang)}>
                <NativeSelectOption value="en">English</NativeSelectOption>
                <NativeSelectOption value="dv">Dhivehi</NativeSelectOption>
              </NativeSelect>
            </div>
          </div>

          {d.channel === "email" && (
            <div className="flex flex-col gap-2">
              <Label htmlFor="v-subject">Subject</Label>
              <Input id="v-subject" dir={dir} lang={d.lang} value={d.subject} onChange={(e) => set("subject", e.target.value)} />
            </div>
          )}

          <div className="flex flex-col gap-2">
            <Label htmlFor="v-body">{d.channel === "email" ? "Text body" : "Message"}</Label>
            <Textarea id="v-body" dir={dir} lang={d.lang} rows={6} value={d.body} onChange={(e) => set("body", e.target.value)} />
            {sms && (
              <p className="text-muted-foreground">
                {sms.encoding === "ucs2" ? "Unicode" : "GSM-7"}: {sms.units} units, {sms.segments} SMS, {sms.remaining} left in this
                part
              </p>
            )}
          </div>

          {d.channel === "email" && (
            <div className="flex flex-col gap-2">
              <Label htmlFor="v-html">HTML body (optional)</Label>
              <Textarea id="v-html" dir={dir} rows={6} value={d.html} onChange={(e) => set("html", e.target.value)} />
            </div>
          )}

          {d.channel === "whatsapp" && (
            <div className="flex flex-col gap-2">
              <Label>Meta approved template (Cloud API only)</Label>
              <div className="flex flex-col gap-2 sm:flex-row">
                <Input placeholder="Template name" value={d.metaTemplateName} onChange={(e) => set("metaTemplateName", e.target.value)} />
                <Input placeholder="Language code" value={d.metaLanguage} onChange={(e) => set("metaLanguage", e.target.value)} />
              </div>
              <Input
                placeholder="Body parameters in order, e.g. visitor, gate"
                value={d.metaParams}
                onChange={(e) => set("metaParams", e.target.value)}
              />
            </div>
          )}

          {save.error && (
            <Alert variant="destructive">
              <AlertDescription>{save.error.message}</AlertDescription>
            </Alert>
          )}
          <ResponsiveDialogFooter>
            <Button type="submit" disabled={save.isPending || !d.body}>
              Save
            </Button>
          </ResponsiveDialogFooter>
        </form>
    </ResponsiveDialog>
  );
}
