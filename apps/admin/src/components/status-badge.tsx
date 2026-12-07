import { Badge } from "@/components/ui/badge";

const VARIANT: Record<string, "default" | "secondary" | "outline" | "destructive"> = {
  delivered: "default",
  read: "default",
  sent: "secondary",
  sending: "secondary",
  partial: "secondary",
  queued: "outline",
  pending: "outline",
  skipped: "outline",
  cancelled: "outline",
  fallback: "outline",
  failed: "destructive",
};

/** A channel with its delivery status, e.g. "whatsapp fallback" next to "sms delivered". */
export function ChannelStatus({ channel, status }: { channel: string; status: string }) {
  return (
    <span className="inline-flex items-center gap-1 text-xs">
      <span className="text-muted-foreground">{CHANNEL_LABEL[channel] ?? channel}</span>
      <StatusBadge status={status} />
    </span>
  );
}

export const CHANNEL_LABEL: Record<string, string> = { whatsapp: "WhatsApp", sms: "SMS", email: "Email" };

export function StatusBadge({ status }: { status: string }) {
  return <Badge variant={VARIANT[status] ?? "outline"}>{status}</Badge>;
}
