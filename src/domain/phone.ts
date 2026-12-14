import { AppError } from "@/server/api/errors";

const ALLOWED_CHARS_REGEX = /^[+\d\s().-]+$/;
const E164_REGEX = /^\+[1-9]\d{6,14}$/;
const STRICT_TEN_DIGIT_REGEX = /^\d{10}$/;

/**
 * Validates strictly a 10-digit mobile number (e.g. "9876543210") for account registration
 * and normalizes it to canonical India E.164 ("+919876543210"). Returns null otherwise.
 */
export function tryNormalizeStrictTenDigitPhone(raw: string): string | null {
  const trimmed = raw.trim();
  if (!STRICT_TEN_DIGIT_REGEX.test(trimmed)) {
    return null;
  }
  return `+91${trimmed}`;
}

/**
 * Normalizes Indian & international phone inputs into canonical E.164 (e.g. "+919876543210").
 * Returns null if invalid.
 */
export function tryNormalizePhoneNumber(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || !ALLOWED_CHARS_REGEX.test(trimmed)) {
    return null;
  }

  let compact = trimmed.replace(/[\s().-]/g, "");
  if (compact.startsWith("00")) {
    compact = `+${compact.slice(2)}`;
  }

  if (compact.startsWith("+")) {
    const rest = compact.slice(1);
    if (rest.includes("+") || !/^\d+$/.test(rest)) {
      return null;
    }
    const candidate = `+${rest}`;
    return E164_REGEX.test(candidate) ? candidate : null;
  }

  if (!/^\d+$/.test(compact)) {
    return null;
  }

  // Strip a single national trunk zero (e.g., 09876543210 -> 9876543210)
  if (compact.length === 11 && compact.startsWith("0")) {
    compact = compact.slice(1);
  }

  // Default 10-digit mobile numbers to India (+91)
  if (compact.length === 10 && /^[6-9]\d{9}$/.test(compact)) {
    return `+91${compact}`;
  }
  if (compact.length === 10) {
    return `+91${compact}`;
  }

  // 12 digits starting with India country code 91 (e.g., 919876543210)
  if (compact.length === 12 && compact.startsWith("91")) {
    const candidate = `+${compact}`;
    return E164_REGEX.test(candidate) ? candidate : null;
  }

  return null;
}

export function normalizePhoneNumber(
  raw: string,
  field = "phone",
): string {
  const normalized = tryNormalizePhoneNumber(raw);
  if (!normalized) {
    throw AppError.validation(
      "Enter a valid mobile number (e.g. 9876543210 or +91 9876543210).",
      { field },
    );
  }
  return normalized;
}
