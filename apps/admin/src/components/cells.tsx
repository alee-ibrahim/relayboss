import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { fmtRelative, fmtTime } from "@/lib/format";

/** "5 minutes ago", with the exact local timestamp in a tooltip. */
export function RelativeTime({ iso, className }: { iso: string; className?: string }) {
  return (
    <Tooltip>
      <TooltipTrigger render={<time dateTime={iso} className={className} />}>{fmtRelative(iso)}</TooltipTrigger>
      <TooltipContent>{fmtTime(iso)}</TooltipContent>
    </Tooltip>
  );
}

/** One line cut with an ellipsis; the full text shows in a tooltip. */
export function Truncated({ text, className }: { text: string; className?: string }) {
  return (
    <Tooltip>
      <TooltipTrigger render={<span className={`block truncate ${className ?? ""}`} />}>{text}</TooltipTrigger>
      <TooltipContent className="max-w-sm break-all">{text}</TooltipContent>
    </Tooltip>
  );
}
