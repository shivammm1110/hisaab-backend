import { describe, expect, it } from "vitest";
import { buildCorsHeaders, isAllowedOrigin } from "@/lib/cors";
import { getClientIp } from "@/server/api/rate-limit";
import { formatInr, parsePaiseFromString } from "@/domain/money";
import { isValidCalendarDate } from "@/lib/dates";
import {
  assertValidTimezone,
  isStrongPassword,
  updateProfileSchema,
} from "@/validation/auth";

describe("Money & Calendar Date domain utilities", () => {
  it("parses decimal rupees to integer paise without parseFloat drift", () => {
    expect(parsePaiseFromString("1833.33")).toBe(183333);
    expect(parsePaiseFromString("₹5,500")).toBe(550000);
    expect(parsePaiseFromString("100.5")).toBe(10050);
    expect(parsePaiseFromString(".05")).toBe(5);
    expect(() => parsePaiseFromString("0")).toThrow();
    expect(() => parsePaiseFromString("-10")).toThrow();
    expect(() => parsePaiseFromString("10.123")).toThrow();
    expect(() => parsePaiseFromString("10000000.01")).toThrow();
  });

  it("formats Indian numbering system cleanly", () => {
    expect(formatInr(12345678)).toBe("₹1,23,456.78");
    expect(formatInr(116666, true)).toBe("+₹1,166.66");
    expect(formatInr(-33333, true)).toBe("−₹333.33");
  });

  it("validates YYYY-MM-DD calendar dates strictly", () => {
    expect(isValidCalendarDate("2026-12-11")).toBe(true);
    expect(isValidCalendarDate("2026-02-29")).toBe(false);
    expect(isValidCalendarDate("2024-02-29")).toBe(true);
    expect(isValidCalendarDate("11-12-2026")).toBe(false);
  });
});

describe("Auth & Profile validation", () => {
  it("enforces min 10 chars and common password blocklist", () => {
    expect(isStrongPassword("short")).toBe(false);
    expect(isStrongPassword("password123")).toBe(false);
    expect(isStrongPassword("1234567890")).toBe(false);
    expect(isStrongPassword("HisaabStrong#2026")).toBe(true);
  });

  it("rejects unexpected keys on updateProfileSchema and invalid timezones", () => {
    expect(() => assertValidTimezone("Invalid/Zone")).toThrow();
    expect(assertValidTimezone("Asia/Kolkata")).toBe("Asia/Kolkata");

    const unknownKey = updateProfileSchema.safeParse({
      name: "Priya",
      role: "admin",
    });
    expect(unknownKey.success).toBe(false);
  });

  it("allows localhost dev origins and native mobile scheme while blocking unknown cross-origins", () => {
    expect(isAllowedOrigin("http://localhost:54321", "http://localhost:3000/api/auth/sign-up/email")).toBe(true);
    expect(isAllowedOrigin("http://127.0.0.1:61234", "http://localhost:3000/api/v1/me")).toBe(true);
    expect(isAllowedOrigin("hisaab://app", "http://192.168.1.5:3000/api/v1/me")).toBe(true);
    expect(isAllowedOrigin("https://evil.example.com", "http://localhost:3000/api/v1/me")).toBe(false);

    const headers = buildCorsHeaders("http://localhost:54321");
    expect(headers["Access-Control-Allow-Origin"]).toBe("http://localhost:54321");
    expect(headers["Access-Control-Allow-Credentials"]).toBe("true");
    expect(headers["Access-Control-Allow-Headers"]).toContain("Idempotency-Key");
  });

  it("extracts proxy client IP from cf-connecting-ip, true-client-ip, and x-forwarded-for", () => {
    const cfReq = new Request("http://localhost:3000/api/auth/sign-in/email", {
      headers: {
        "cf-connecting-ip": "203.0.113.10",
        "x-forwarded-for": "10.0.0.1, 172.16.0.1",
      },
    });
    expect(getClientIp(cfReq)).toBe("203.0.113.10");

    const xffReq = new Request("http://localhost:3000/api/auth/sign-in/email", {
      headers: {
        "x-forwarded-for": "198.51.100.7, 10.0.0.2",
      },
    });
    expect(getClientIp(xffReq)).toBe("198.51.100.7");
  });
});
