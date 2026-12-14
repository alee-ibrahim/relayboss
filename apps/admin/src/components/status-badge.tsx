import { BellIcon, MailIcon, MessageCircleIcon, MessageSquareTextIcon, type LucideIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";

/**
 * Meaning colours for delivery states, as subtle tints on the stock Badge variants:
 * delivered/read green, sent blue, queued/sending muted, partial/fallback amber, failed destructive.
 */
export const TONE = {
  success: "bg-emerald-500/10 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-400",
  info: "bg-sky-500/10 text-sky-700 dark:bg-sky-500/15 dark:text-sky-400",
  warning: "bg-amber-500/10 text-amber-700 dark:bg-amber-500/15 dark:text-amber-400",
  muted: "text-muted-foreground",
} as const;

const STYLE: Record<string, { variant: "secondary" | "outline" | "destructive"; tone?: keyof typeof TONE }> = {
  delivered: { variant: "secondary", tone: "success" },
  read: { variant: "secondary", tone: "success" },
  sent: { variant: "secondary", tone: "info" },
  partial: { variant: "secondary", tone: "warning" },
  fallback: { variant: "secondary", tone: "warning" },
  sending: { variant: "secondary", tone: "muted" },
  queued: { variant: "secondary", tone: "muted" },
  pending: { variant: "secondary", tone: "muted" },
  skipped: { variant: "outline", tone: "muted" },
  cancelled: { variant: "outline", tone: "muted" },
  failed: { variant: "destructive" },
};

export const CHANNEL_LABEL: Record<string, string> = { whatsapp: "WhatsApp", sms: "SMS", email: "Email", push: "Push" };

const CHANNEL_ICON: Record<string, LucideIcon> = {
  whatsapp: MessageCircleIcon,
  sms: MessageSquareTextIcon,
  email: MailIcon,
  push: BellIcon,
};

export function ChannelIcon({ channel, className = "size-3.5 shrink-0 text-muted-foreground" }: { channel: string; className?: string }) {
  const Icon = CHANNEL_ICON[channel] ?? MessageSquareTextIcon;
  return <Icon aria-hidden className={className} />;
}

/** A channel with its delivery status, e.g. a WhatsApp icon + "fallback" next to an SMS icon + "delivered". */
export function ChannelStatus({ channel, status }: { channel: string; status: string }) {
  return (
    <span className="inline-flex items-center gap-1 text-xs" title={`${CHANNEL_LABEL[channel] ?? channel}: ${status}`}>
      <ChannelIcon channel={channel} />
      <span className="sr-only">{CHANNEL_LABEL[channel] ?? channel}</span>
      <StatusBadge status={status} />
    </span>
  );
}

export function StatusBadge({ status }: { status: string }) {
  const s = STYLE[status] ?? { variant: "outline" as const };
  return (
    <Badge variant={s.variant} className={s.tone ? TONE[s.tone] : undefined}>
      {status}
    </Badge>
  );
}
