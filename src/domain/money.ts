import { AppError } from "@/server/api/errors";

export const MIN_PAISE = 1;
export const MAX_PAISE = 1_000_000_000; // ₹1,00,00,000 (₹1 crore)

const VALID_RUPEE_PATTERN = /^\d+(?:\.\d{0,2})?$/;

/**
 * Parses a decimal rupee string into integer paise without using parseFloat.
 * Implements Section F2 of the Hisaab blueprint.
 */
export function parsePaiseFromString(rawInput: string, field = "amount"): number {
  const cleaned = rawInput.trim().replace(/[₹,\s]/g, "");
  if (!cleaned) {
    throw AppError.validation("Amount is required.", { field });
  }
  if (cleaned.startsWith("-")) {
    throw AppError.validation("Amount must be positive.", { field });
  }

  const normalized = cleaned.startsWith(".") ? `0${cleaned}` : cleaned;
  if (!VALID_RUPEE_PATTERN.test(normalized)) {
    throw AppError.validation(
      "Enter a valid amount with at most two decimal places.",
      { field },
    );
  }

  const [rupeesPart, decimalPart = ""] = normalized.split(".");
  const rupees = Number(rupeesPart);
  const paisePart = Number(decimalPart.padEnd(2, "0"));

  if (!Number.isSafeInteger(rupees) || rupees > Math.floor(MAX_PAISE / 100) + 1) {
    throw AppError.validation("Amount exceeds maximum limit.", { field });
  }

  const totalPaise = rupees * 100 + paisePart;
  assertValidPaise(totalPaise, field);
  return totalPaise;
}

export function assertValidPaise(
  value: number,
  field = "amountPaise",
  min = MIN_PAISE,
  max = MAX_PAISE,
): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw AppError.validation(
      `Amount must be an integer between ${min} and ${max} paise.`,
      { field },
    );
  }
  return value;
}

export function formatInr(paise: number, showSign = false): string {
  const isNeg = paise < 0;
  const abs = Math.abs(Math.trunc(paise));
  const rupees = Math.floor(abs / 100);
  const cents = String(abs % 100).padStart(2, "0");
  const grouped = rupees.toLocaleString("en-IN");
  const sign = isNeg ? "−" : showSign && paise > 0 ? "+" : "";
  return `${sign}₹${grouped}.${cents}`;
}

export function formatDecimalInr(paise: number): string {
  const isNeg = paise < 0;
  const abs = Math.abs(Math.trunc(paise));
  const rupees = Math.floor(abs / 100);
  const cents = String(abs % 100).padStart(2, "0");
  return `${isNeg ? "-" : ""}${rupees}.${cents}`;
}
