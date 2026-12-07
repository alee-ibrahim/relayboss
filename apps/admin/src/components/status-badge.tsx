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
  failed: "destructive",
};

export function StatusBadge({ status }: { status: string }) {
  return <Badge variant={VARIANT[status] ?? "outline"}>{status}</Badge>;
}
