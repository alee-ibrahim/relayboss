/**
 * Normalise a phone number to E.164 digits without the plus sign
 * (the form WhatsApp and most SMS gateways expect), e.g. "9607xxxxxx".
 *
 * Numbers without a country code get `defaultCountryCode` when their length
 * matches `localLength` (7 for the Maldives). Returns null when the input
 * cannot be a phone number.
 */
export function normalizePhone(
  input: string,
  opts: { defaultCountryCode?: string; localLength?: number } = {},
): string | null {
  const trimmed = input.trim();
  const hasPlus = trimmed.startsWith("+");
  let digits = trimmed.replace(/[\s\-().]/g, "").replace(/^\+/, "");
  if (!/^\d+$/.test(digits)) return null;
  if (!hasPlus && digits.startsWith("00")) digits = digits.slice(2);
  const { defaultCountryCode, localLength } = opts;
  if (!hasPlus && defaultCountryCode && localLength && digits.length === localLength) {
    digits = defaultCountryCode + digits;
  }
  if (digits.length < 8 || digits.length > 15) return null;
  return digits;
}

export function normalizeEmail(input: string): string {
  return input.trim().toLowerCase();
}

/** Mask a recipient for logs: 9607123456 -> 960712****. */
export function maskRecipient(value: string): string {
  const at = value.indexOf("@");
  if (at > 0) return `${value.slice(0, Math.min(2, at))}***${value.slice(at)}`;
  if (value.length <= 4) return "****";
  return `${value.slice(0, value.length - 4)}****`;
}
