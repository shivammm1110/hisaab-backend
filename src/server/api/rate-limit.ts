import { AppError } from "@/server/api/errors";

interface Bucket {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, Bucket>();

/**
 * Simple sliding-window rate limiter for auth, OTP, reset, and invite endpoints.
 */
export function enforceRateLimit(
  key: string,
  limit: number,
  windowMs: number,
): void {
  const now = Date.now();
  const existing = buckets.get(key);
  if (!existing || now >= existing.resetAt) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return;
  }
  if (existing.count >= limit) {
    const retryAfterSeconds = Math.ceil((existing.resetAt - now) / 1000);
    throw AppError.rateLimited(
      `Too many attempts. Try again in ${retryAfterSeconds}s.`,
    );
  }
  existing.count += 1;
}

export function clearRateLimits(): void {
  buckets.clear();
}

export function getClientIp(req: Request): string {
  const cfIp = req.headers.get("cf-connecting-ip")?.trim();
  if (cfIp) return cfIp;

  const trueClientIp = req.headers.get("true-client-ip")?.trim();
  if (trueClientIp) return trueClientIp;

  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded) {
    return forwarded.split(",")[0]?.trim() || "unknown";
  }
  return req.headers.get("x-real-ip")?.trim() || "127.0.0.1";
}
