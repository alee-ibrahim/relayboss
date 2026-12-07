// GSM 03.38 basic character set (one septet each).
const GSM7_BASIC =
  "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?" +
  "¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà";
// Extension table: each costs two septets (escape + char).
const GSM7_EXTENDED = "^{}\\[~]|€\f";

const BASIC = new Set(GSM7_BASIC);
const EXTENDED = new Set(GSM7_EXTENDED);

export type SmsEncoding = "gsm7" | "ucs2";

export interface SmsInfo {
  encoding: SmsEncoding;
  /** Septets for GSM-7, UTF-16 code units for UCS-2. */
  units: number;
  segments: number;
  /** Units left in the last segment. */
  remaining: number;
}

export function smsInfo(text: string): SmsInfo {
  let septets = 0;
  let gsm = true;
  for (const ch of text) {
    if (BASIC.has(ch)) septets += 1;
    else if (EXTENDED.has(ch)) septets += 2;
    else {
      gsm = false;
      break;
    }
  }
  if (gsm) {
    const segments = septets <= 160 ? 1 : Math.ceil(septets / 153);
    const per = segments === 1 ? 160 : 153;
    return { encoding: "gsm7", units: septets, segments, remaining: segments * per - septets };
  }
  // UCS-2 counts UTF-16 code units; characters outside the BMP take two.
  const units = text.length;
  const segments = units <= 70 ? 1 : Math.ceil(units / 67);
  const per = segments === 1 ? 70 : 67;
  return { encoding: "ucs2", units, segments, remaining: segments * per - units };
}

/** Thaana (Dhivehi) is always UCS-2, so a single SMS holds 70 characters. */
export function checkSmsLength(text: string, maxSegments: number): { ok: boolean; info: SmsInfo } {
  const info = smsInfo(text);
  return { ok: info.segments <= maxSegments, info };
}
