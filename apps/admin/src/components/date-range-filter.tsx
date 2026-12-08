import { CalendarIcon } from "lucide-react";
import { useState } from "react";
import type { DateRange } from "react-day-picker";
import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

/** "YYYY-MM-DD" (local) <-> Date. */
export function dayToDate(day: string): Date | undefined {
  return day ? new Date(`${day}T00:00:00`) : undefined;
}
export function dateToDay(d: Date | undefined): string {
  if (!d) return "";
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

const short = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" });

export function fmtDayRange(from: string, to: string): string {
  const f = dayToDate(from);
  const t = dayToDate(to);
  if (f && t) return from === to ? short.format(f) : `${short.format(f)} – ${short.format(t)}`;
  if (f) return `From ${short.format(f)}`;
  if (t) return `Until ${short.format(t)}`;
  return "";
}

/** A dashed "Date" button opening a range Calendar in a Popover; days are local "YYYY-MM-DD". */
export function DateRangeFilter({
  from,
  to,
  onChange,
}: {
  from: string;
  to: string;
  onChange: (from: string, to: string) => void;
}) {
  const [open, setOpen] = useState(false);
  // Captured once: the calendar opens on last month and this month, and later days are disabled.
  const [today] = useState(() => new Date());
  const label = fmtDayRange(from, to);
  const selected: DateRange | undefined = from || to ? { from: dayToDate(from), to: dayToDate(to) } : undefined;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger render={<Button variant="outline" size="sm" className={label ? undefined : "border-dashed"} />}>
        <CalendarIcon />
        {label || "Date"}
      </PopoverTrigger>
      <PopoverContent className="w-auto p-0" align="start">
        <Calendar
          mode="range"
          numberOfMonths={2}
          defaultMonth={selected?.from ?? new Date(today.getFullYear(), today.getMonth() - 1, 1)}
          selected={selected}
          disabled={{ after: today }}
          onSelect={(r) => onChange(dateToDay(r?.from), dateToDay(r?.to))}
        />
        {label && (
          <div className="border-t p-2">
            <Button
              variant="ghost"
              size="sm"
              className="w-full"
              onClick={() => {
                onChange("", "");
                setOpen(false);
              }}
            >
              Clear dates
            </Button>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
