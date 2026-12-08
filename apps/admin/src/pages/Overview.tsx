import { useQuery } from "@tanstack/react-query";
import {
  AlertTriangleIcon,
  ArrowRightIcon,
  CheckCircle2Icon,
  RepeatIcon,
  SendIcon,
  TrendingDownIcon,
  TrendingUpIcon,
  type LucideIcon,
} from "lucide-react";
import { Link } from "react-router";
import { Area, AreaChart, CartesianGrid, XAxis, YAxis } from "recharts";
import { MessagesEmpty, MessageCards, MessageTable } from "@/components/message-table";
import { PageHeader } from "@/components/page-header";
import { CHANNEL_LABEL, ChannelIcon, TONE } from "@/components/status-badge";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { ChartContainer, ChartTooltip, ChartTooltipContent, type ChartConfig } from "@/components/ui/chart";
import { Skeleton } from "@/components/ui/skeleton";
import { api, unwrap, type ChannelStats } from "@/lib/api";
import { deliveryTotals } from "@/lib/delivery";
import { fmtDuration, fmtPercent } from "@/lib/format";

const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;

const volumeConfig = {
  whatsapp: { label: "WhatsApp", color: "var(--chart-1)" },
  sms: { label: "SMS", color: "var(--chart-2)" },
  email: { label: "Email", color: "var(--chart-3)" },
} satisfies ChartConfig;

/** Local midnight (the admin's time zone), `addDays` from today. */
function startOfDay(addDays = 0) {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + addDays);
  return d.toISOString();
}

/** Every number on the page refreshes this often; ranges are worked out again on each refresh. */
const REFRESH_MS = 15_000;

type RangeKey = "today" | "yesterday" | "day" | "weeks";

/** The ranges at fetch time, so "today" and "last 24 hours" move with the clock (and roll over at midnight). */
function rangeOf(key: RangeKey) {
  const now = new Date().toISOString();
  switch (key) {
    case "today":
      return { from: startOfDay(), to: now, tz: TZ };
    case "yesterday":
      return { from: startOfDay(-1), to: startOfDay(), tz: TZ };
    case "day":
      return { from: new Date(Date.now() - 86_400_000).toISOString(), to: now, tz: TZ };
    case "weeks":
      return { from: startOfDay(-13), to: now, tz: TZ };
  }
}

type Trend = { text: string; up: boolean; good: boolean } | null;

/** Change against yesterday: relative for counts, in percentage points for rates. */
function trend(today: number | null, yesterday: number | null, kind: "count" | "rate", higherIsGood: boolean): Trend {
  if (today === null || yesterday === null) return null;
  const diff = today - yesterday;
  if (kind === "rate") {
    const pts = Math.round(diff * 1000) / 10;
    return { text: `${pts >= 0 ? "+" : ""}${pts} pts vs yesterday`, up: diff >= 0, good: diff === 0 || diff > 0 === higherIsGood };
  }
  if (yesterday === 0) return today === 0 ? { text: "Same as yesterday", up: true, good: true } : null;
  const pct = Math.round((diff / yesterday) * 100);
  return { text: `${pct >= 0 ? "+" : ""}${pct}% vs yesterday`, up: diff >= 0, good: diff === 0 || diff > 0 === higherIsGood };
}

function StatCard({ title, icon: Icon, value, note, change }: { title: string; icon: LucideIcon; value: string | null; note?: string; change: Trend }) {
  const TrendIcon = change?.up ? TrendingUpIcon : TrendingDownIcon;
  return (
    <Card>
      <CardHeader>
        <CardDescription>{title}</CardDescription>
        <CardAction>
          <Icon aria-hidden className="size-4 text-muted-foreground" />
        </CardAction>
        <CardTitle className="text-2xl font-semibold tabular-nums sm:text-3xl">{value ?? <Skeleton className="mt-1 h-8 w-20" />}</CardTitle>
      </CardHeader>
      <CardFooter className="flex-col items-start gap-1 border-t-0 bg-transparent pt-0 text-xs text-muted-foreground">
        {change ? (
          <span className={`inline-flex items-center gap-1 font-medium ${change.good ? "text-emerald-700 dark:text-emerald-400" : "text-destructive"}`}>
            <TrendIcon aria-hidden className="size-3.5" />
            {change.text}
          </span>
        ) : (
          <span>No comparison yet</span>
        )}
        {note && <span>{note}</span>}
      </CardFooter>
    </Card>
  );
}

type Health = { label: string; tone: "success" | "warning" | "muted" | "destructive" };

function healthOf(c: ChannelStats["channels"][number] | undefined): Health {
  if (!c || c.total === 0) return { label: "No traffic", tone: "muted" };
  const failure = c.failure_rate ?? 0;
  if (failure < 0.1) return { label: "Operational", tone: "success" };
  if (failure < 0.3) return { label: "Degraded", tone: "warning" };
  return { label: "Failing", tone: "destructive" };
}

function HealthBadge({ health }: { health: Health }) {
  return health.tone === "destructive" ? (
    <Badge variant="destructive">{health.label}</Badge>
  ) : (
    <Badge variant="secondary" className={TONE[health.tone]}>
      {health.label}
    </Badge>
  );
}

function ProviderCard({
  channel,
  stats,
  health,
  detail,
}: {
  channel: "whatsapp" | "sms" | "email";
  stats: ChannelStats["channels"][number] | undefined;
  health: Health;
  detail?: string;
}) {
  return (
    <Card size="sm">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <ChannelIcon channel={channel} className="size-4 text-muted-foreground" />
          {CHANNEL_LABEL[channel]}
        </CardTitle>
        <CardDescription className="truncate">
          {detail ?? "Last 24 hours"}
          {stats?.accepted ? ` · ${stats.accepted} awaiting receipt` : ""}
        </CardDescription>
        <CardAction>
          <HealthBadge health={health} />
        </CardAction>
      </CardHeader>
      <CardContent className="grid grid-cols-3 gap-2 text-xs">
        <div className="flex flex-col gap-0.5">
          <span className="text-muted-foreground">Delivered</span>
          <span className="text-sm font-medium tabular-nums">{stats ? fmtPercent(stats.delivery_rate) : "-"}</span>
        </div>
        <div className="flex flex-col gap-0.5">
          <span className="text-muted-foreground">Failed</span>
          <span className="text-sm font-medium tabular-nums">{stats ? stats.failed : "-"}</span>
        </div>
        <div className="flex flex-col gap-0.5">
          <span className="text-muted-foreground">Median</span>
          <span className="text-sm font-medium tabular-nums">{stats ? fmtDuration(stats.median_seconds_to_deliver) : "-"}</span>
        </div>
      </CardContent>
    </Card>
  );
}

/** Landing page: today's numbers against yesterday, volume, provider health and the latest messages. */
export function OverviewPage() {
  // Stable keys; each fetch works the range out again, so a page left open keeps counting new messages and statuses.
  const breakdown = (key: "today" | "yesterday") =>
    ({
      queryKey: ["analytics", "breakdown", "overview", key],
      queryFn: async () => unwrap(await api.analytics.breakdown.$get({ query: rangeOf(key) })),
      refetchInterval: REFRESH_MS,
    }) as const;
  const channels = (key: "today" | "yesterday" | "day") =>
    ({
      queryKey: ["analytics", "channels", "overview", key],
      queryFn: async () => unwrap(await api.analytics.channels.$get({ query: rangeOf(key) })),
      refetchInterval: REFRESH_MS,
    }) as const;

  const today = useQuery(breakdown("today"));
  const yesterday = useQuery(breakdown("yesterday"));
  const chToday = useQuery(channels("today"));
  const chYesterday = useQuery(channels("yesterday"));
  const ch24h = useQuery(channels("day"));
  const volume = useQuery({
    queryKey: ["analytics", "volume", "overview", "weeks"],
    queryFn: async () => unwrap(await api.analytics.volume.$get({ query: rangeOf("weeks") })),
    refetchInterval: REFRESH_MS,
  });
  const recent = useQuery({
    queryKey: ["messages", "recent"],
    refetchInterval: REFRESH_MS,
    queryFn: async () => unwrap(await api.messages.$get({ query: { limit: "8" } })),
  });
  const wa = useQuery({
    queryKey: ["whatsapp-status"],
    queryFn: async () => unwrap(await api.whatsapp.status.$get()),
    refetchInterval: 30_000,
  });

  const t = today.data?.totals;
  const y = yesterday.data?.totals;
  const rate = (n: number | undefined, total: number | undefined) => (total ? (n ?? 0) / total : null);
  const dToday = deliveryTotals(chToday.data);
  const dYesterday = deliveryTotals(chYesterday.data);
  const waToday = chToday.data?.channels.find((c) => c.channel === "whatsapp");
  const waYesterday = chYesterday.data?.channels.find((c) => c.channel === "whatsapp");
  const stat24 = (c: string) => ch24h.data?.channels.find((x) => x.channel === c);

  const waStats = stat24("whatsapp");
  const waHealth: Health = wa.data && !wa.data.connected ? { label: "Disconnected", tone: "destructive" } : healthOf(waStats);
  const error = today.error ?? recent.error ?? volume.error;

  return (
    <>
      <PageHeader
        title="Overview"
        description={`Today since midnight (${TZ}), compared with yesterday. Refreshes every 15 seconds.`}
        actions={
          <>
            <Button variant="outline" size="sm" nativeButton={false} render={<Link to="/analytics" />}>
              Analytics
            </Button>
            <Button size="sm" nativeButton={false} render={<Link to="/messages" />}>
              View messages
              <ArrowRightIcon />
            </Button>
          </>
        }
      />

      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error.message}</AlertDescription>
        </Alert>
      )}

      <div className="grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4">
        <StatCard
          title="Sent today"
          icon={SendIcon}
          value={t ? t.total.toLocaleString() : null}
          change={trend(t?.total ?? null, y?.total ?? null, "count", true)}
          note={t ? `${t.in_flight} still in flight` : undefined}
        />
        <StatCard
          title="Delivery rate"
          icon={CheckCircle2Icon}
          value={dToday ? fmtPercent(dToday.rate) : null}
          change={trend(dToday?.rate ?? null, dYesterday?.rate ?? null, "rate", true)}
          note={
            dToday
              ? `${dToday.delivered.toLocaleString()} of ${dToday.settled.toLocaleString()} deliveries${dToday.accepted ? `, ${dToday.accepted} awaiting receipt` : ""}`
              : undefined
          }
        />
        <StatCard
          title="Failures"
          icon={AlertTriangleIcon}
          value={t ? t.failed.toLocaleString() : null}
          change={trend(t?.failed ?? null, y?.failed ?? null, "count", false)}
          note={t ? `${fmtPercent(rate(t.failed, t.total))} of today's messages` : undefined}
        />
        <StatCard
          title="SMS fallback rate"
          icon={RepeatIcon}
          value={chToday.data ? fmtPercent(waToday?.fallback_rate ?? null) : null}
          change={trend(waToday?.fallback_rate ?? null, waYesterday?.fallback_rate ?? null, "rate", false)}
          note={waToday ? `${waToday.fallback} of ${waToday.total} WhatsApp deliveries` : undefined}
        />
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle>Deliveries</CardTitle>
            <CardDescription>Last 14 days, by channel</CardDescription>
            <CardAction>
              <Button variant="ghost" size="sm" nativeButton={false} render={<Link to="/analytics" />}>
                Details
                <ArrowRightIcon />
              </Button>
            </CardAction>
          </CardHeader>
          <CardContent className="flex-1">
            {volume.data ? (
              <ChartContainer config={volumeConfig} className="aspect-auto h-64 w-full lg:h-full lg:min-h-64">
                <AreaChart data={volume.data.points} accessibilityLayer margin={{ left: 0, right: 8 }}>
                  <CartesianGrid vertical={false} />
                  <XAxis dataKey="t" tickLine={false} axisLine={false} minTickGap={24} tickFormatter={(v: string) => v.slice(5)} />
                  <YAxis tickLine={false} axisLine={false} allowDecimals={false} width={36} />
                  <ChartTooltip content={<ChartTooltipContent indicator="line" />} />
                  <Area dataKey="email" type="monotone" stackId="a" fill="var(--color-email)" fillOpacity={0.4} stroke="var(--color-email)" />
                  <Area dataKey="sms" type="monotone" stackId="a" fill="var(--color-sms)" fillOpacity={0.4} stroke="var(--color-sms)" />
                  <Area dataKey="whatsapp" type="monotone" stackId="a" fill="var(--color-whatsapp)" fillOpacity={0.4} stroke="var(--color-whatsapp)" />
                </AreaChart>
              </ChartContainer>
            ) : (
              <Skeleton className="h-64 w-full" />
            )}
          </CardContent>
        </Card>

        <div className="flex flex-col gap-4">
          <ProviderCard
            channel="whatsapp"
            stats={waStats}
            health={waHealth}
            detail={wa.data ? `${wa.data.provider} · ${wa.data.state}` : undefined}
          />
          <ProviderCard channel="sms" stats={stat24("sms")} health={healthOf(stat24("sms"))} />
          <ProviderCard channel="email" stats={stat24("email")} health={healthOf(stat24("email"))} />
        </div>
      </div>

      <Card className="gap-0 pb-0">
        <CardHeader className="border-b">
          <CardTitle>Recent messages</CardTitle>
          <CardDescription>The latest 8, refreshed every 15 seconds</CardDescription>
          <CardAction>
            <Button variant="outline" size="sm" nativeButton={false} render={<Link to="/messages" />}>
              View all
            </Button>
          </CardAction>
        </CardHeader>
        <div className="hidden lg:block">
          <MessageTable items={recent.data?.items} loading={recent.isPending} rows={8} empty={<MessagesEmpty filtered={false} />} showSender={false} />
        </div>
        <div className="p-3 lg:hidden">
          <MessageCards items={recent.data?.items} loading={recent.isPending} empty={<MessagesEmpty filtered={false} />} />
        </div>
      </Card>
    </>
  );
}
