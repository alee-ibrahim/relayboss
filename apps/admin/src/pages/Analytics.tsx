import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router";
import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from "recharts";
import { PageHeader } from "@/components/page-header";
import { CHANNEL_LABEL } from "@/components/status-badge";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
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
import { api, unwrap } from "@/lib/api";
import { deliveryTotals } from "@/lib/delivery";
import { fmtDuration, fmtPercent, localDayIso } from "@/lib/format";
import { stickyCol } from "@/lib/responsive";

const PRESETS = { "1": "Last 24 hours", "7": "Last 7 days", "30": "Last 30 days", "90": "Last 90 days", custom: "Custom" } as const;
type Preset = keyof typeof PRESETS;

const volumeConfig = {
  whatsapp: { label: "WhatsApp", color: "var(--chart-1)" },
  sms: { label: "SMS", color: "var(--chart-2)" },
  email: { label: "Email", color: "var(--chart-3)" },
} satisfies ChartConfig;

const ratesConfig = {
  delivered: { label: "Delivered", color: "var(--chart-2)" },
  failed: { label: "Failed", color: "var(--chart-4)" },
  fallback: { label: "Fell back to SMS", color: "var(--chart-5)" },
} satisfies ChartConfig;

const timingConfig = {
  median: { label: "Median", color: "var(--chart-2)" },
  p90: { label: "90th percentile", color: "var(--chart-4)" },
} satisfies ChartConfig;

const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;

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

function Counts({ total, delivered, failed }: { total: number; delivered: number; failed: number }) {
  return (
    <>
      <TableCell className="text-right tabular-nums">{total}</TableCell>
      <TableCell className="text-right tabular-nums">{fmtPercent(total ? delivered / total : null)}</TableCell>
      <TableCell className="text-right tabular-nums">{failed}</TableCell>
    </>
  );
}

/** Volume, delivery and failure rates, fallback, timing, top apps and failure reasons. */
export function AnalyticsPage() {
  const [preset, setPreset] = useState<Preset>("30");
  const [fromDay, setFromDay] = useState("");
  const [toDay, setToDay] = useState("");
  const [app, setApp] = useState("");
  // Fixed per selection so the queries share one range (and one cache key).
  const [now, setNow] = useState(() => Date.now());

  const range =
    preset === "custom"
      ? { ...(fromDay ? { from: localDayIso(fromDay) } : {}), ...(toDay ? { to: localDayIso(toDay, 1) } : {}) }
      : { from: new Date(now - Number(preset) * 86_400_000).toISOString(), to: new Date(now).toISOString() };
  const query = { ...range, ...(app ? { app } : {}), tz: TZ };

  const apps = useQuery({ queryKey: ["apps"], queryFn: async () => unwrap(await api.apps.$get()) });
  const volume = useQuery({
    queryKey: ["analytics", "volume", query],
    queryFn: async () => unwrap(await api.analytics.volume.$get({ query })),
  });
  const channels = useQuery({
    queryKey: ["analytics", "channels", query],
    queryFn: async () => unwrap(await api.analytics.channels.$get({ query })),
  });
  const breakdown = useQuery({
    queryKey: ["analytics", "breakdown", query],
    queryFn: async () => unwrap(await api.analytics.breakdown.$get({ query })),
  });

  const error = volume.error ?? channels.error ?? breakdown.error;
  const wa = channels.data?.channels.find((c) => c.channel === "whatsapp");
  const totals = breakdown.data?.totals;
  const dt = deliveryTotals(channels.data);
  const rates = (channels.data?.channels ?? []).map((c) => ({
    channel: CHANNEL_LABEL[c.channel] ?? c.channel,
    delivered: c.delivery_rate === null ? 0 : Math.round(c.delivery_rate * 1000) / 10,
    failed: c.failure_rate === null ? 0 : Math.round(c.failure_rate * 1000) / 10,
    fallback: c.fallback_rate === null ? 0 : Math.round(c.fallback_rate * 1000) / 10,
  }));
  const timing = (channels.data?.channels ?? []).map((c) => ({
    channel: CHANNEL_LABEL[c.channel] ?? c.channel,
    median: c.median_seconds_to_deliver ?? 0,
    p90: c.p90_seconds_to_deliver ?? 0,
  }));
  const hourly = volume.data?.bucket === "hour";

  return (
    <>
      <PageHeader
        title="Analytics"
        description={`Volume, delivery and failure rates, fallback and timing. Times in ${TZ}.`}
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
          </>
        }
      />

      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error.message}</AlertDescription>
        </Alert>
      )}

      <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-5">
        <Kpi title="Messages" value={totals ? String(totals.total) : "-"} note={totals ? `${totals.in_flight} in flight` : undefined} />
        <Kpi
          title="Delivered"
          value={dt ? fmtPercent(dt.rate) : "-"}
          note={dt ? `${dt.delivered} of ${dt.settled} deliveries${dt.accepted ? `, ${dt.accepted} awaiting receipt` : ""}` : undefined}
        />
        <Kpi
          title="Failed"
          value={totals ? fmtPercent(totals.total ? totals.failed / totals.total : null) : "-"}
          note={totals ? `${totals.failed} messages` : undefined}
        />
        <Kpi
          title="WhatsApp → SMS fallback"
          value={wa ? fmtPercent(wa.fallback_rate) : "-"}
          note={wa ? `${wa.fallback} of ${wa.total} WhatsApp deliveries` : undefined}
        />
        <Kpi
          title="Median time to deliver"
          value={wa ? fmtDuration(wa.median_seconds_to_deliver) : "-"}
          note="WhatsApp; other channels below"
        />
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Deliveries over time</CardTitle>
          <CardDescription>Per {hourly ? "hour" : "day"}, stacked by channel (skipped deliveries not counted)</CardDescription>
        </CardHeader>
        <CardContent>
          {volume.data ? (
            <ChartContainer config={volumeConfig} className="aspect-auto h-56 w-full sm:h-72">
              <BarChart data={volume.data.points} accessibilityLayer>
                <CartesianGrid vertical={false} />
                <XAxis
                  dataKey="t"
                  tickLine={false}
                  axisLine={false}
                  minTickGap={24}
                  tickFormatter={(t: string) => (hourly ? t.slice(11) : t.slice(5))}
                />
                <YAxis tickLine={false} axisLine={false} allowDecimals={false} width={40} />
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

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Delivery and failure rate</CardTitle>
            <CardDescription>% of attempted deliveries per channel</CardDescription>
          </CardHeader>
          <CardContent>
            {channels.data ? (
              <ChartContainer config={ratesConfig} className="aspect-auto h-64 w-full">
                <BarChart data={rates} accessibilityLayer>
                  <CartesianGrid vertical={false} />
                  <XAxis dataKey="channel" tickLine={false} axisLine={false} />
                  <YAxis tickLine={false} axisLine={false} domain={[0, 100]} unit="%" width={48} />
                  <ChartTooltip content={<ChartTooltipContent />} />
                  <ChartLegend content={<ChartLegendContent />} />
                  <Bar dataKey="delivered" fill="var(--color-delivered)" radius={4} />
                  <Bar dataKey="failed" fill="var(--color-failed)" radius={4} />
                  <Bar dataKey="fallback" fill="var(--color-fallback)" radius={4} />
                </BarChart>
              </ChartContainer>
            ) : (
              <Skeleton className="h-64 w-full" />
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Time to deliver</CardTitle>
            <CardDescription>Seconds from queued to delivered, per channel</CardDescription>
          </CardHeader>
          <CardContent>
            {channels.data ? (
              <ChartContainer config={timingConfig} className="aspect-auto h-64 w-full">
                <BarChart data={timing} accessibilityLayer>
                  <CartesianGrid vertical={false} />
                  <XAxis dataKey="channel" tickLine={false} axisLine={false} />
                  <YAxis tickLine={false} axisLine={false} unit="s" width={56} />
                  <ChartTooltip content={<ChartTooltipContent />} />
                  <ChartLegend content={<ChartLegendContent />} />
                  <Bar dataKey="median" fill="var(--color-median)" radius={4} />
                  <Bar dataKey="p90" fill="var(--color-p90)" radius={4} />
                </BarChart>
              </ChartContainer>
            ) : (
              <Skeleton className="h-64 w-full" />
            )}
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Channels</CardTitle>
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className={stickyCol}>Channel</TableHead>
                <TableHead className="text-right">Attempted</TableHead>
                <TableHead className="text-right">Delivered</TableHead>
                <TableHead className="text-right">Read</TableHead>
                <TableHead className="text-right">Failed</TableHead>
                <TableHead className="text-right">In flight</TableHead>
                <TableHead className="text-right">Skipped</TableHead>
                <TableHead className="text-right">Fallback</TableHead>
                <TableHead className="text-right">Median</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {channels.data?.channels.map((c) => (
                <TableRow key={c.channel}>
                  <TableCell className={stickyCol}>{CHANNEL_LABEL[c.channel]}</TableCell>
                  <TableCell className="text-right tabular-nums">{c.total}</TableCell>
                  <TableCell className="text-right tabular-nums">
                    {c.delivered} ({fmtPercent(c.delivery_rate)})
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{c.read}</TableCell>
                  <TableCell className="text-right tabular-nums">
                    {c.failed} ({fmtPercent(c.failure_rate)})
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{c.in_flight}</TableCell>
                  <TableCell className="text-right tabular-nums">{c.skipped}</TableCell>
                  <TableCell className="text-right tabular-nums">{c.channel === "whatsapp" ? `${c.fallback} (${fmtPercent(c.fallback_rate)})` : "-"}</TableCell>
                  <TableCell className="text-right tabular-nums">{fmtDuration(c.median_seconds_to_deliver)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Top apps</CardTitle>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className={stickyCol}>App</TableHead>
                  <TableHead className="text-right">Messages</TableHead>
                  <TableHead className="text-right">Delivered</TableHead>
                  <TableHead className="text-right">Failed</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {breakdown.data?.apps.map((a) => (
                  <TableRow key={a.app}>
                    <TableCell className={stickyCol}>
                      <Link to={`/messages?app=${encodeURIComponent(a.app)}`}>{a.app}</Link>
                    </TableCell>
                    <Counts {...a} />
                  </TableRow>
                ))}
                {breakdown.data?.apps.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={4} className="text-muted-foreground">
                      No messages in this range.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Failures by reason</CardTitle>
            <CardDescription>Failed and skipped deliveries</CardDescription>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Channel</TableHead>
                  <TableHead>Reason</TableHead>
                  <TableHead className="text-right">Deliveries</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {breakdown.data?.failures.map((f) => (
                  <TableRow key={`${f.channel}:${f.reason}`}>
                    <TableCell>{CHANNEL_LABEL[f.channel]}</TableCell>
                    <TableCell className="whitespace-normal">{f.reason.replaceAll("_", " ")}</TableCell>
                    <TableCell className="text-right tabular-nums">{f.count}</TableCell>
                  </TableRow>
                ))}
                {breakdown.data?.failures.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={3} className="text-muted-foreground">
                      No failures in this range.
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
