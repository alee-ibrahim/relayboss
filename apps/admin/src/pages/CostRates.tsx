import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCwIcon, RotateCcwIcon } from "lucide-react";
import { useState, type ChangeEvent, type ComponentProps, type ReactNode } from "react";
import { PageHeader } from "@/components/page-header";
import { ResponsiveDialog, ResponsiveDialogFooter } from "@/components/responsive-dialog";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { api, unwrap, type CostRates } from "@/lib/api";
import { fmtTime } from "@/lib/format";

/** The form keeps every number as typed; it is parsed on save. */
type Form = {
  display_currency: string;
  fx: string;
  sms_per_segment: string;
  sms_currency: string;
  evo_per_message: string;
  evo_currency: string;
  meta_marketing: string;
  meta_utility: string;
  meta_authentication: string;
  meta_service: string;
  meta_currency: string;
  email_per_1000: string;
  email_free: string;
  email_currency: string;
};

function toForm(r: CostRates): Form {
  return {
    display_currency: r.display_currency,
    fx: Object.entries(r.fx)
      .map(([c, v]) => `${c}=${v}`)
      .join(", "),
    sms_per_segment: String(r.sms.per_segment),
    sms_currency: r.sms.currency,
    evo_per_message: String(r.whatsapp_evolution.per_message),
    evo_currency: r.whatsapp_evolution.currency,
    meta_marketing: String(r.whatsapp_meta.marketing),
    meta_utility: String(r.whatsapp_meta.utility),
    meta_authentication: String(r.whatsapp_meta.authentication),
    meta_service: String(r.whatsapp_meta.service),
    meta_currency: r.whatsapp_meta.currency,
    email_per_1000: String(r.email.per_1000),
    email_free: String(r.email.free_per_month),
    email_currency: r.email.currency,
  };
}

/** Parse the form; throws a readable message on bad input (the API validates again). */
function fromForm(f: Form): CostRates {
  const num = (v: string, label: string) => {
    const n = Number(v.trim());
    if (v.trim() === "" || !Number.isFinite(n) || n < 0) throw new Error(`${label}: enter a number of 0 or more`);
    return n;
  };
  const cur = (v: string) => v.trim().toUpperCase();
  const fx: Record<string, number> = {};
  for (const part of f.fx.split(",").map((p) => p.trim()).filter(Boolean)) {
    const [c, v] = part.split("=").map((x) => x.trim());
    if (!c || !v || !(Number(v) > 0)) throw new Error(`Exchange rates: "${part}" is not CUR=rate, e.g. USD=15.42`);
    fx[c.toUpperCase()] = Number(v);
  }
  return {
    display_currency: cur(f.display_currency),
    fx,
    sms: { per_segment: num(f.sms_per_segment, "SMS per segment"), currency: cur(f.sms_currency) },
    whatsapp_evolution: { per_message: num(f.evo_per_message, "Evolution per message"), currency: cur(f.evo_currency) },
    whatsapp_meta: {
      marketing: num(f.meta_marketing, "Meta marketing"),
      utility: num(f.meta_utility, "Meta utility"),
      authentication: num(f.meta_authentication, "Meta authentication"),
      service: num(f.meta_service, "Meta service"),
      currency: cur(f.meta_currency),
    },
    email: {
      per_1000: num(f.email_per_1000, "Email per 1,000"),
      free_per_month: Math.floor(num(f.email_free, "Free emails per month")),
      currency: cur(f.email_currency),
    },
  };
}

function Field({ id, label, hint, children }: { id: string; label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

/** Per-channel rate table used to estimate costs, the display currency and exchange rates, and recalculation. */
export function CostRatesPage() {
  const qc = useQueryClient();
  const view = useQuery({ queryKey: ["cost-rates"], queryFn: async () => unwrap(await api.settings["cost-rates"].$get()) });
  // Null until the admin edits something: the form shows the saved rates.
  const [edited, setEdited] = useState<Form | null>(null);
  const form = edited ?? (view.data ? toForm(view.data.rates) : null);
  const [confirm, setConfirm] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const onSaved = (data: unknown) => {
    qc.setQueryData(["cost-rates"], data);
    qc.invalidateQueries({ queryKey: ["analytics", "cost"] });
  };
  const save = useMutation({
    mutationFn: async (rates: CostRates) => unwrap(await api.settings["cost-rates"].$put({ json: rates })),
    onSuccess: onSaved,
  });
  const reset = useMutation({
    mutationFn: async () => unwrap(await api.settings["cost-rates"].$delete()),
    onSuccess: (data) => {
      onSaved(data);
      setEdited(null);
    },
  });
  const recalc = useMutation({
    mutationFn: async () => unwrap(await api.costs.recalculate.$post({ json: {} })),
    onSuccess: () => {
      setConfirm(false);
      qc.invalidateQueries({ queryKey: ["analytics", "cost"] });
    },
  });

  const set = (k: keyof Form) => (e: ChangeEvent<HTMLInputElement>) => {
    if (form) setEdited({ ...form, [k]: e.target.value });
  };
  const input = (k: keyof Form, extra: ComponentProps<typeof Input> = {}) =>
    form ? <Input id={k} value={form[k]} onChange={set(k)} {...extra} /> : <Skeleton className="h-8 w-full" />;
  const money = (k: keyof Form) => input(k, { inputMode: "decimal" });
  const currency = (k: keyof Form) => input(k, { className: "uppercase", maxLength: 3, autoCapitalize: "characters" });
  const error = view.error ?? save.error ?? reset.error ?? formError;
  const v = view.data;

  return (
    <>
      <PageHeader
        title="Cost rates"
        description="Rates used to estimate what each delivery costs when the provider does not report it."
        actions={
          <>
            {v && <Badge variant="secondary">{v.source === "settings" ? `Changed by ${v.updated_by ?? "an admin"}, ${fmtTime(v.updated_at)}` : "From environment (COST_*)"}</Badge>}
            <Button size="sm" variant="outline" onClick={() => setConfirm(true)}>
              <RefreshCwIcon />
              Recalculate estimates
            </Button>
          </>
        }
      />

      {error && (
        <Alert variant="destructive">
          <AlertDescription>{typeof error === "string" ? error : error.message}</AlertDescription>
        </Alert>
      )}
      {recalc.data && (
        <Alert>
          <AlertTitle>Estimates recalculated</AlertTitle>
          <AlertDescription>
            {recalc.data.updated} re-priced, {recalc.data.filled} older deliveries given a cost, {recalc.data.provider_kept} provider-reported costs kept.
          </AlertDescription>
        </Alert>
      )}

      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (!form) return;
          try {
            setFormError(null);
            save.mutate(fromForm(form));
          } catch (err) {
            setFormError((err as Error).message);
          }
        }}
      >
        <div className="grid gap-4 lg:grid-cols-2">
          <Card>
            <CardHeader>
              <CardTitle>SMS</CardTitle>
              <CardDescription>MsgOwl. Segments: 160 characters (153 when split), 70 (67) for Thaana and other Unicode.</CardDescription>
            </CardHeader>
            <CardContent className="grid grid-cols-2 gap-4">
              <Field id="sms_per_segment" label="Per segment">
                {money("sms_per_segment")}
              </Field>
              <Field id="sms_currency" label="Currency">
                {currency("sms_currency")}
              </Field>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Email</CardTitle>
              <CardDescription>Cloudflare Email Service. The free allowance restarts every calendar month (UTC).</CardDescription>
            </CardHeader>
            <CardContent className="grid grid-cols-2 gap-4 sm:grid-cols-3">
              <Field id="email_per_1000" label="Per 1,000 emails">
                {money("email_per_1000")}
              </Field>
              <Field id="email_free" label="Free per month">
                {input("email_free", { inputMode: "numeric" })}
              </Field>
              <Field id="email_currency" label="Currency">
                {currency("email_currency")}
              </Field>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>WhatsApp (Meta)</CardTitle>
              <CardDescription>
                Per billable message, by the pricing category Meta reports in its status webhooks. Messages Meta marks free cost 0.
              </CardDescription>
            </CardHeader>
            <CardContent className="grid grid-cols-2 gap-4 sm:grid-cols-3">
              <Field id="meta_marketing" label="Marketing">
                {money("meta_marketing")}
              </Field>
              <Field id="meta_utility" label="Utility">
                {money("meta_utility")}
              </Field>
              <Field id="meta_authentication" label="Authentication">
                {money("meta_authentication")}
              </Field>
              <Field id="meta_service" label="Service">
                {money("meta_service")}
              </Field>
              <Field id="meta_currency" label="Currency">
                {currency("meta_currency")}
              </Field>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>WhatsApp (Evolution)</CardTitle>
              <CardDescription>WhatsApp Web has no per-message charge; leave 0 unless you want to count something.</CardDescription>
            </CardHeader>
            <CardContent className="grid grid-cols-2 gap-4">
              <Field id="evo_per_message" label="Per message">
                {money("evo_per_message")}
              </Field>
              <Field id="evo_currency" label="Currency">
                {currency("evo_currency")}
              </Field>
            </CardContent>
          </Card>
        </div>

        <Card>
          <CardHeader>
            <CardTitle>Display currency</CardTitle>
            <CardDescription>Analytics and the CSV export add every cost up in this currency.</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4 sm:grid-cols-[10rem_1fr]">
            <Field id="display_currency" label="Currency">
              {currency("display_currency")}
            </Field>
            <Field id="fx" label="Exchange rates" hint="Display-currency units per 1 unit of each other currency, e.g. USD=15.42">
              {input("fx")}
            </Field>
          </CardContent>
          <CardFooter className="flex flex-wrap justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              disabled={!v || v.source === "env" || reset.isPending}
              onClick={() => reset.mutate()}
            >
              <RotateCcwIcon />
              Reset to environment
            </Button>
            <Button type="submit" disabled={!form || save.isPending}>
              Save rates
            </Button>
          </CardFooter>
        </Card>
      </form>
      {save.isSuccess && <p className="text-sm text-muted-foreground">Saved. New deliveries use these rates; recorded costs change only when you recalculate.</p>}

      <ResponsiveDialog open={confirm} onClose={() => setConfirm(false)} title="Recalculate estimates?">
        <p className="text-sm text-muted-foreground">
          Every estimated cost is worked out again with the rates in effect now, and older deliveries without a cost get one. Costs reported by a
          provider are kept. Analytics and past monthly exports will change.
        </p>
        {recalc.error && (
          <Alert variant="destructive">
            <AlertDescription>{recalc.error.message}</AlertDescription>
          </Alert>
        )}
        <ResponsiveDialogFooter>
          <Button variant="outline" onClick={() => setConfirm(false)}>
            Cancel
          </Button>
          <Button onClick={() => recalc.mutate()} disabled={recalc.isPending}>
            Recalculate
          </Button>
        </ResponsiveDialogFooter>
      </ResponsiveDialog>
    </>
  );
}
