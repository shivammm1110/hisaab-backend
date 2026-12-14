const LOCAL_DEV_ORIGIN_REGEX =
  /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

export function isAllowedOrigin(
  origin: string | null | undefined,
  reqUrl?: string,
  extraPermitted: readonly string[] = [],
): boolean {
  if (!origin) return false;
  if (origin === "hisaab://app") return true;

  const appOrigins = (process.env.APP_ORIGIN ?? "http://localhost:3000")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);
  const betterAuthUrl = process.env.BETTER_AUTH_URL ?? "http://localhost:3000";

  const permitted = new Set<string>([
    ...appOrigins,
    betterAuthUrl,
    ...extraPermitted,
  ]);
  if (reqUrl) {
    try {
      permitted.add(new URL(reqUrl).origin);
    } catch {
      // Ignore malformed request URL
    }
  }

  if (permitted.has(origin)) {
    return true;
  }

  if (
    process.env.NODE_ENV !== "production" &&
    LOCAL_DEV_ORIGIN_REGEX.test(origin)
  ) {
    return true;
  }

  return false;
}

export function buildCorsHeaders(
  origin: string | null | undefined,
  reqUrl?: string,
  extraPermitted: readonly string[] = [],
): Record<string, string> {
  if (!origin || !isAllowedOrigin(origin, reqUrl, extraPermitted)) {
    return {};
  }
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Credentials": "true",
    "Access-Control-Allow-Methods": "GET, POST, PATCH, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, Idempotency-Key",
    Vary: "Origin",
  };
}
