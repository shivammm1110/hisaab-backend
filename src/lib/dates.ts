import { AppError } from "@/server/api/errors";

const YMD_REGEX = /^\d{4}-\d{2}-\d{2}$/;

export function isValidCalendarDate(ymd: string): boolean {
  if (!YMD_REGEX.test(ymd)) return false;
  const parts = ymd.split("-");
  const y = Number(parts[0]);
  const m = Number(parts[1]);
  const d = Number(parts[2]);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

export function assertValidCalendarDate(ymd: string, field = "date"): string {
  if (!isValidCalendarDate(ymd)) {
    throw AppError.validation("Invalid YYYY-MM-DD calendar date.", { field });
  }
  return ymd;
}

export function todayCalendarDate(timeZone = "Asia/Kolkata"): string {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return formatter.format(new Date());
}

const YM_REGEX = /^\d{4}-\d{2}$/;

export function isValidYearMonth(ym: string): boolean {
  if (!YM_REGEX.test(ym)) return false;
  const [, monthStr] = ym.split("-");
  const m = Number(monthStr);
  return m >= 1 && m <= 12;
}

export function assertValidYearMonth(ym: string, field = "month"): string {
  if (!isValidYearMonth(ym)) {
    throw AppError.validation("Invalid YYYY-MM month.", { field });
  }
  return ym;
}

export function getYearMonthBounds(ym: string): {
  startDate: string;
  endDate: string;
} {
  assertValidYearMonth(ym);
  const [yStr, mStr] = ym.split("-");
  const year = Number(yStr);
  const month = Number(mStr);
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return {
    startDate: `${yStr}-${mStr}-01`,
    endDate: `${yStr}-${mStr}-${String(lastDay).padStart(2, "0")}`,
  };
}

export function lastNYearMonths(endYm: string, count: number): string[] {
  assertValidYearMonth(endYm);
  const [yStr, mStr] = endYm.split("-");
  const year = Number(yStr);
  const monthIndex = Number(mStr) - 1;
  const result: string[] = [];

  for (let offset = count - 1; offset >= 0; offset--) {
    const dt = new Date(Date.UTC(year, monthIndex - offset, 1));
    const y = dt.getUTCFullYear();
    const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
    result.push(`${y}-${m}`);
  }
  return result;
}
