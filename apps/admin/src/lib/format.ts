/**
 * A stored (normalised, digits-only, with country code) phone number, easier to read: "9601234567" → "+960 123 4567",
 * "12025550199" → "+1 202 555 0199". Other countries get the "+" only; anything not all digits is shown as stored.
 */
export function fmtPhone(phone: string): string {
  if (!/^\d{7,15}$/.test(phone)) return phone;
  const mv = /^960(\d{3})(\d{4})$/.exec(phone);
  if (mv) return `+960 ${mv[1]} ${mv[2]}`;
  const nanp = /^1(\d{3})(\d{3})(\d{4})$/.exec(phone);
  if (nanp) return `+1 ${nanp[1]} ${nanp[2]} ${nanp[3]}`;
  return `+${phone}`;
}

export function fmtTime(iso: string | null | undefined): string {
  return iso ? new Date(iso).toLocaleString() : "-";
}

const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });

/** "3 minutes ago"; falls back to the date after a week. */
export function fmtRelative(iso: string, now = Date.now()): string {
  const s = Math.round((new Date(iso).getTime() - now) / 1000);
  const abs = Math.abs(s);
  if (abs < 60) return relative.format(s, "second");
  if (abs < 3600) return relative.format(Math.round(s / 60), "minute");
  if (abs < 86_400) return relative.format(Math.round(s / 3600), "hour");
  if (abs < 7 * 86_400) return relative.format(Math.round(s / 86_400), "day");
  return new Date(iso).toLocaleDateString();
}

export function fmtDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined) return "-";
  if (seconds < 1) return `${Math.round(seconds * 1000)} ms`;
  if (seconds < 90) return `${Math.round(seconds * 10) / 10} s`;
  if (seconds < 5400) return `${Math.round(seconds / 6) / 10} min`;
  return `${Math.round(seconds / 360) / 10} h`;
}

export function fmtPercent(rate: number | null | undefined): string {
  return rate === null || rate === undefined ? "-" : `${Math.round(rate * 1000) / 10}%`;
}

export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 102.4) / 10} KB`;
  return `${Math.round(n / 104_857.6) / 10} MB`;
}

/** Seconds between two ISO times, or null. */
export function secondsBetween(from: string | null | undefined, to: string | null | undefined): number | null {
  if (!from || !to) return null;
  return (new Date(to).getTime() - new Date(from).getTime()) / 1000;
}

/** Start of a local calendar day ("YYYY-MM-DD"), plus `addDays`, as an ISO timestamp. */
export function localDayIso(day: string, addDays = 0): string {
  const d = new Date(`${day}T00:00:00`);
  d.setDate(d.getDate() + addDays);
  return d.toISOString();
}

/**
 * "MVR 12.40". `precise` keeps up to 5 decimals for per-message amounts (an email costs USD 0.00035); totals use the
 * currency's usual 2.
 */
export function fmtMoney(amount: number | null | undefined, currency: string, opts: { precise?: boolean } = {}): string {
  if (amount === null || amount === undefined) return "-";
  try {
    return new Intl.NumberFormat(undefined, {
      style: "currency",
      currency,
      currencyDisplay: "code",
      minimumFractionDigits: 2,
      maximumFractionDigits: opts.precise ? 5 : 2,
    }).format(amount);
  } catch {
    return `${currency} ${amount.toFixed(2)}`;
  }
}

/** The origin (scheme, host, port) of an http(s) URL, as the API stores it; null when it is not one. */
export function linkOriginOf(value: string): string | null {
  try {
    const u = new URL(value);
    return u.protocol === "https:" || u.protocol === "http:" ? u.origin : null;
  } catch {
    return null;
  }
}
