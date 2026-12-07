import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Separator } from "@/components/ui/separator";
import { api, unwrap, type TemplateItem } from "@/lib/api";

type Lang = "dv" | "en";

/** Render every variant of a template in one language with sample variables. */
export function TemplatePreviewDialog({ template, onClose }: { template: TemplateItem; onClose: () => void }) {
  const [lang, setLang] = useState<Lang>("en");
  const [vars, setVars] = useState<Record<string, string>>({});
  const names = [...new Set(template.variants.filter((v) => v.lang === lang).flatMap((v) => v.variables))];
  const dir = lang === "dv" ? "rtl" : "ltr";

  const preview = useMutation({
    mutationFn: async () =>
      unwrap(await api.templates[":id"].preview.$post({ param: { id: template.id }, json: { lang, vars } })),
  });

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Preview {template.key}</DialogTitle>
        </DialogHeader>
        <form
          className="flex max-h-[70vh] flex-col gap-4 overflow-auto"
          onSubmit={(e) => {
            e.preventDefault();
            preview.mutate();
          }}
        >
          <div className="flex flex-col gap-2">
            <Label htmlFor="p-lang">Language</Label>
            <NativeSelect id="p-lang" value={lang} onChange={(e) => setLang(e.target.value as Lang)}>
              <NativeSelectOption value="en">English</NativeSelectOption>
              <NativeSelectOption value="dv">Dhivehi</NativeSelectOption>
            </NativeSelect>
          </div>
          {names.map((name) => (
            <div key={name} className="flex flex-col gap-2">
              <Label htmlFor={`p-${name}`}>{name}</Label>
              <Input
                id={`p-${name}`}
                dir={dir}
                lang={lang}
                value={vars[name] ?? ""}
                onChange={(e) => setVars((prev) => ({ ...prev, [name]: e.target.value }))}
              />
            </div>
          ))}
          <DialogFooter>
            <Button type="submit" disabled={preview.isPending}>
              Render
            </Button>
          </DialogFooter>

          {preview.error && (
            <Alert variant="destructive">
              <AlertDescription>{preview.error.message}</AlertDescription>
            </Alert>
          )}
          {preview.data?.items.map((item) => (
            <div key={item.channel} className="flex flex-col gap-2">
              <Separator />
              <div className="flex items-center gap-2">
                <Badge variant="outline">{item.channel}</Badge>
                {item.ok && item.sms && (
                  <Badge variant="secondary">
                    {item.sms.encoding} · {item.sms.segments} SMS
                  </Badge>
                )}
              </div>
              {item.ok ? (
                <div dir={dir} lang={lang} className="whitespace-pre-wrap">
                  {item.subject ? `${item.subject}\n\n` : ""}
                  {item.text}
                </div>
              ) : (
                <Alert variant="destructive">
                  <AlertDescription>Missing variables: {item.missing.join(", ")}</AlertDescription>
                </Alert>
              )}
            </div>
          ))}
        </form>
      </DialogContent>
    </Dialog>
  );
}
