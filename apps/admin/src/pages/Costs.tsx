import { useMutation, useQuery } from "@tanstack/react-query";
import { DownloadIcon, SettingsIcon, TriangleAlertIcon } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router";
import { Bar, BarChart, CartesianGrid, Line, LineChart, XAxis, YAxis } from "recharts";
import { PageHeader } from "@/components/page-header";
import { CHANNEL_LABEL, ChannelIcon } from "@/components/status-badge";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  ChartContainer,
  ChartLegend,
  ChartLegendContent,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "@/components/ui/chart";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api, downloadCostCsv, unwrap } from "@/lib/api";
import { fmtMoney, fmtPercent, fmtRelative, fmtTime, localDayIso } from "@/lib/format";
import { cardActionStack, cardHeaderStack, stickyCol } from "@/lib/responsive";

const PRESETS = { "7": "Last 7 days", "30": "Last 30 days", "90": "Last 90 days", "365": "Last 12 months", custom: "Custom" } as const;
type Preset = keyof typeof PRESETS;

const costConfig = {
  whatsapp: { label: "WhatsApp", color: "var(--chart-1)" },
  sms: { label: "SMS", color: "var(--chart-2)" },
  email: { label: "Email", color: "var(--chart-3)" },
} satisfies ChartConfig;

const creditsConfig = {
  credits: { label: "SMS credits", color: "var(--chart-2)" },
} satisfies ChartConfig;

const balanceConfig = {
  balance: { label: "Balance", color: "var(--chart-2)" },
} satisfies ChartConfig;

const fmtCount = (n: number) => Math.round(n).toLocaleString();
const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
const fmtCompact = (n: number) => compact.format(n);
/** "Dec 8" in local time. */
const fmtDay = (iso: string) => new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });

const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
const UNIT_LABEL: Record<string, string> = { sms: "segments", whatsapp: "billed messages", email: "emails" };

function Kpi({ title, value, note }: { title: string; value: string; note?: string }) {
  return (
    <Card size="sm">
      <CardHeader>
        <CardDescription>{title}</CardDescription>
        <CardTitle className="text-2xl font-semibold tabular-nums">{value}</CardTitle>
      </CardHeader>
      {note && <CardContent className="text-xs text-muted-foreground">{note}</CardContent>}
    </Card>
  );
}

/** "2026-11" for the month before now, in local time. */
function lastMonth(): string {
  const d = new Date();
  d.setDate(1);
  d.setMonth(d.getMonth() - 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

/** Cost over time by channel, by app and sender, per message, the month so far and the SMS balance. */
export function CostsPage() {
  const [preset, setPreset] = useState<Preset>("30");
  const [fromDay, setFromDay] = useState("");
  const [toDay, setToDay] = useState("");
  const [app, setApp] = useState("");
  const [month, setMonth] = useState(lastMonth);
  const [now, setNow] = useState(() => Date.now());

  const range =
    preset === "custom"
      ? { ...(fromDay ? { from: localDayIso(fromDay) } : {}), ...(toDay ? { to: localDayIso(toDay, 1) } : {}) }
      : { from: new Date(now - Number(preset) * 86_400_000).toISOString(), to: new Date(now).toISOString() };
  const query = { ...range, ...(app ? { app } : {}), tz: TZ };

  const apps = useQuery({ queryKey: ["apps"], queryFn: async () => unwrap(await api.apps.$get()) });
  const cost = useQuery({
    queryKey: ["analytics", "cost", query],
    queryFn: async () => unwrap(await api.analytics.cost.$get({ query })),
  });
  const csv = useMutation({ mutationFn: () => downloadCostCsv(month, TZ) });

  const c = cost.data;
  const cur = c?.display_currency ?? "MVR";
  const money = (n: number | null | undefined, precise = false) => fmtMoney(n, cur, { precise });
  const hourly = c?.bucket === "hour";
  const appName = (id: string) => apps.data?.items.find((a) => a.id === id)?.name ?? id;
  const estimatedShare = c && c.totals.cost > 0 ? Math.round((c.totals.estimated_cost / c.totals.cost) * 100) : null;
  const balance = c?.sms_balance;
  const credits = balance?.unit === "credits";
  const checked = balance ? `checked ${fmtRelative(balance.checked_at)}` : "";
  /** An amount of the balance's unit: "1,200 credits" or "MVR 240.00". */
  const use = (n: number | null) => (n === null ? "-" : credits ? `${fmtCount(n)} credits` : fmtMoney(n, balance?.currency ?? cur));
  const basisNote =
    balance?.days_left_basis === "account"
      ? "at the account burn (all systems)"
      : balance?.days_left_basis === "relayboss"
        ? "at RelayBoss's own use (no balance history yet)"
        : "";
  const balanceNote = !balance
    ? c
      ? "Not read yet (hourly check)"
      : undefined
    : [
        balance.days_left !== null ? `About ${Math.floor(balance.days_left)} days left ${basisNote}` : "Not going down in the last 7 days",
        ...(credits ? [`worth about ${fmtMoney(balance.estimated_value, balance.currency)} (estimated)`] : []),
        checked,
      ].join(" · ");
  const lowDays = balance && balance.alert_days > 0 && balance.account_days_left !== null && balance.account_days_left < balance.alert_days;
  const error = cost.error ?? csv.error;

  return (
    <>
      <PageHeader
        title="Costs"
        description={`What sending costs, per channel, app and sender, in ${cur}. Times in ${TZ}.`}
        actions={
          <>
            <NativeSelect
              id="range"
              aria-label="Range"
              size="sm"
              value={preset}
              onChange={(e) => {
                setPreset(e.target.value as Preset);
                setNow(Date.now());
              }}
            >
              {Object.entries(PRESETS).map(([k, label]) => (
                <NativeSelectOption key={k} value={k}>
                  {label}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            {preset === "custom" && (
              <>
                <Input id="from" aria-label="From" type="date" className="h-7 w-auto" value={fromDay} onChange={(e) => setFromDay(e.target.value)} />
                <Input id="to" aria-label="To" type="date" className="h-7 w-auto" value={toDay} onChange={(e) => setToDay(e.target.value)} />
              </>
            )}
            <NativeSelect id="app" aria-label="App" size="sm" value={app} onChange={(e) => setApp(e.target.value)}>
              <NativeSelectOption value="">All apps</NativeSelectOption>
              {apps.data?.items.map((a) => (
                <NativeSelectOption key={a.id} value={a.id}>
                  {a.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            <Button size="sm" variant="outline" nativeButton={false} render={<Link to="/cost-rates" />}>
              <SettingsIcon />
              Rates
            </Button>
          </>
        }
      />

      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error.message}</AlertDescription>
        </Alert>
      )}
      {c && c.unconverted.length > 0 && (
        <Alert>
          <AlertDescription>
            Left out of the totals, no exchange rate to {cur}: {c.unconverted.map((u) => `${u.currency} ${u.amount}`).join(", ")}. Add the rate under
            Cost rates.
          </AlertDescription>
        </Alert>
      )}

      <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-5">
        <Kpi
          title="Cost in range"
          value={c ? money(c.totals.cost) : "-"}
          note={estimatedShare !== null ? `${estimatedShare}% estimated from rates` : c ? "Nothing costed in this range" : undefined}
        />
        <Kpi
          title="Per message"
          value={c ? money(c.totals.cost_per_message, true) : "-"}
          note={c ? `${c.totals.messages} messages` : undefined}
        />
        <Kpi
          title="Per delivered message"
          value={c ? money(c.totals.cost_per_delivered_message, true) : "-"}
          note={c ? `${c.totals.delivered_messages} delivered` : undefined}
        />
        <Kpi
          title={`This month (${c?.month.month ?? "…"})`}
          value={c ? money(c.month.month_to_date) : "-"}
          note={c ? `Projected ${money(c.month.projected)} · last month ${money(c.month.previous_month)}` : undefined}
        />
        <Kpi
          title={balance && !credits ? "SMS balance" : "SMS credits left"}
          value={balance ? (credits ? fmtCount(balance.balance) : fmtMoney(balance.balance, balance.currency)) : "-"}
          note={balanceNote}
        />
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Cost over time</CardTitle>
          <CardDescription>
            Per {hourly ? "hour" : "day"}, stacked by channel, in {cur}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {c ? (
            <ChartContainer config={costConfig} className="aspect-auto h-56 w-full sm:h-72">
              <BarChart data={c.points} accessibilityLayer>
                <CartesianGrid vertical={false} />
                <XAxis dataKey="t" tickLine={false} axisLine={false} minTickGap={24} tickFormatter={(t: string) => (hourly ? t.slice(11) : t.slice(5))} />
                <YAxis tickLine={false} axisLine={false} width={56} />
                <ChartTooltip content={<ChartTooltipContent />} />
                <ChartLegend content={<ChartLegendContent />} />
                <Bar dataKey="whatsapp" stackId="a" fill="var(--color-whatsapp)" />
                <Bar dataKey="sms" stackId="a" fill="var(--color-sms)" />
                <Bar dataKey="email" stackId="a" fill="var(--color-email)" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ChartContainer>
          ) : (
            <Skeleton className="h-72 w-full" />
          )}
        </CardContent>
      </Card>

      {balance && (
        <div className="grid gap-4 lg:grid-cols-2">
          <Card>
            <CardHeader>
              <CardTitle>SMS balance burn</CardTitle>
              <CardDescription>
                The {balance.provider} account is shared with other systems. Burn is the balance's drop over the last 7 days (top-ups left out).
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              <dl className="grid gap-3 sm:grid-cols-2">
                <div className="rounded-lg border p-3">
                  <dt className="text-sm text-muted-foreground">Account burn (all systems)</dt>
                  <dd className="mt-1 text-lg font-semibold tabular-nums">
                    {balance.account_daily_burn !== null ? `${use(balance.account_daily_burn)}/day` : "-"}
                  </dd>
                  <dd className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                    {balance.account_daily_burn === null ? (
                      "Needs 6 hours of hourly balance checks"
                    ) : balance.account_days_left === null ? (
                      "Not going down"
                    ) : (
                      <>
                        <Badge variant={lowDays ? "destructive" : "secondary"}>
                          {lowDays && <TriangleAlertIcon />}
                          {Math.floor(balance.account_days_left)} days left
                        </Badge>
                        {balance.alert_days > 0 && <span>alert below {balance.alert_days} days</span>}
                      </>
                    )}
                  </dd>
                </div>
                <div className="rounded-lg border p-3">
                  <dt className="text-sm text-muted-foreground">RelayBoss share</dt>
                  <dd className="mt-1 text-lg font-semibold tabular-nums">
                    {balance.relayboss_daily !== null ? `${use(balance.relayboss_daily)}/day` : "None"}
                  </dd>
                  <dd className="mt-1 text-xs text-muted-foreground">
                    {balance.relayboss_share !== null
                      ? `${fmtPercent(balance.relayboss_share)} of the account burn`
                      : credits
                        ? "From the segments RelayBoss sent"
                        : "From RelayBoss's SMS cost"}
                  </dd>
                </div>
              </dl>
              {balance.history.length > 1 ? (
                <ChartContainer config={balanceConfig} className="aspect-auto h-40 w-full sm:h-48">
                  <LineChart data={balance.history} accessibilityLayer margin={{ left: 4, right: 4 }}>
                    <CartesianGrid vertical={false} />
                    <XAxis dataKey="t" tickLine={false} axisLine={false} minTickGap={32} tickFormatter={fmtDay} />
                    <YAxis tickLine={false} axisLine={false} width={56} domain={["auto", "auto"]} tickFormatter={fmtCompact} />
                    <ChartTooltip content={<ChartTooltipContent labelFormatter={(_, p) => fmtTime(p[0]?.payload?.t)} />} />
                    <Line dataKey="balance" type="linear" stroke="var(--color-balance)" strokeWidth={2} dot={false} isAnimationActive={false} />
                  </LineChart>
                </ChartContainer>
              ) : (
                <p className="text-sm text-muted-foreground">The balance over time shows here after a few hourly checks.</p>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>SMS credits used per day</CardTitle>
              <CardDescription>
                RelayBoss only, last 7 days, all apps, from the segments recorded on each SMS (one credit per segment)
                {balance.daily_credits !== null ? ` · average ${fmtCount(balance.daily_credits)} a day` : ""}
              </CardDescription>
            </CardHeader>
            <CardContent>
              <ChartContainer config={creditsConfig} className="aspect-auto h-40 w-full sm:h-48">
                <BarChart data={balance.credits_by_day} accessibilityLayer>
                  <CartesianGrid vertical={false} />
                  <XAxis dataKey="day" tickLine={false} axisLine={false} tickFormatter={(d: string) => d.slice(5)} />
                  <YAxis tickLine={false} axisLine={false} width={56} allowDecimals={false} />
                  <ChartTooltip content={<ChartTooltipContent />} />
                  <Bar dataKey="credits" fill="var(--color-credits)" radius={[4, 4, 0, 0]} />
                </BarChart>
              </ChartContainer>
            </CardContent>
          </Card>
        </div>
      )}

      <Card>
        <CardHeader>
          <CardTitle>By channel</CardTitle>
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className={stickyCol}>Channel</TableHead>
                <TableHead className="text-right">Cost</TableHead>
                <TableHead className="text-right">Units</TableHead>
                <TableHead className="text-right">Deliveries</TableHead>
                <TableHead className="text-right">Per delivery</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {c?.channels.map((ch) => (
                <TableRow key={ch.channel}>
                  <TableCell className={stickyCol}>
                    <span className="inline-flex items-center gap-1.5">
                      <ChannelIcon channel={ch.channel} />
                      {CHANNEL_LABEL[ch.channel]}
                    </span>
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{money(ch.cost)}</TableCell>
                  <TableCell className="text-right tabular-nums">
                    {ch.units} <span className="text-muted-foreground">{UNIT_LABEL[ch.channel]}</span>
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{ch.deliveries}</TableCell>
                  <TableCell className="text-right tabular-nums">{money(ch.cost_per_delivery, true)}</TableCell>
                </TableRow>
              ))}
              {cost.isPending && (
                <TableRow>
                  <TableCell colSpan={5}>
                    <Skeleton className="h-5 w-full" />
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader className={cardHeaderStack}>
            <CardTitle>By app</CardTitle>
            <CardDescription>Monthly CSV per app for billing</CardDescription>
            <CardAction className={cardActionStack}>
              <Input id="month" aria-label="Month" type="month" className="h-7 w-auto" value={month} onChange={(e) => setMonth(e.target.value)} />
              <Button size="sm" variant="outline" disabled={!month || csv.isPending} onClick={() => csv.mutate()}>
                <DownloadIcon />
                CSV
              </Button>
            </CardAction>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className={stickyCol}>App</TableHead>
                  <TableHead className="text-right">Cost</TableHead>
                  <TableHead className="text-right">Deliveries</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {c?.apps.map((a) => (
                  <TableRow key={a.app}>
                    <TableCell className={stickyCol}>
                      <Link to={`/messages?app=${encodeURIComponent(a.app)}`} className="hover:underline">
                        {appName(a.app)}
                      </Link>
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{money(a.cost)}</TableCell>
                    <TableCell className="text-right tabular-nums">{a.deliveries}</TableCell>
                  </TableRow>
                ))}
                {c?.apps.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={3} className="text-muted-foreground">
                      No costed deliveries in this range.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>By sender</CardTitle>
            <CardDescription>SMS sender IDs, email addresses and WhatsApp senders</CardDescription>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className={stickyCol}>Sender</TableHead>
                  <TableHead className="text-right">Cost</TableHead>
                  <TableHead className="text-right">Deliveries</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {c?.senders.map((s) => (
                  <TableRow key={`${s.channel}:${s.sender}`}>
                    <TableCell className={stickyCol}>
                      <span className="inline-flex min-w-0 items-center gap-1.5">
                        <ChannelIcon channel={s.channel} />
                        <span className="truncate">{s.sender === "default" ? `Default ${CHANNEL_LABEL[s.channel]} sender` : s.sender}</span>
                      </span>
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{money(s.cost)}</TableCell>
                    <TableCell className="text-right tabular-nums">{s.deliveries}</TableCell>
                  </TableRow>
                ))}
                {c?.senders.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={3} className="text-muted-foreground">
                      No costed deliveries in this range.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      </div>
    </>
  );
}
