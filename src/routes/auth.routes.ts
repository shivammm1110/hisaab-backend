import { toNodeHandler } from "better-auth/node";
import type { Request as ExpressRequest, Response as ExpressResponse } from "express";
import { AppError } from "@/server/api/errors";
import { sendWebResponse, toWebRequest } from "@/server/api/express-adapter";
import { enforceRateLimit, getClientIp } from "@/server/api/rate-limit";
import { assertCsrfOrigin, fail } from "@/server/api/response";
import { getAuth } from "@/server/auth/auth";

const RATE_LIMITED_AUTH_PATHS = new Set([
  "/api/auth/sign-in/email",
  "/api/auth/sign-up/email",
  "/api/auth/email-otp/send-verification-otp",
  "/api/auth/email-otp/verify-email",
  "/api/auth/email-otp/request-password-reset",
  "/api/auth/forget-password/email-otp",
  "/api/auth/email-otp/reset-password",
]);

/**
 * Express catch-all handler for `/api/auth/*` mounted before body-parsing middleware
 * so Better Auth's Node adapter receives the raw request stream cleanly.
 */
export async function authExpressHandler(
  req: ExpressRequest,
  res: ExpressResponse,
): Promise<void> {
  try {
    const metaReq = toWebRequest(req, { includeBody: false });
    assertCsrfOrigin(metaReq);

    const pathname = new URL(metaReq.url).pathname;
    if (RATE_LIMITED_AUTH_PATHS.has(pathname)) {
      const ip = getClientIp(metaReq);
      enforceRateLimit(`auth:${ip}:${pathname}`, 15, 60_000);
    }

    const auth = await getAuth();
    await toNodeHandler(auth)(req, res);
  } catch (err) {
    if (err instanceof AppError) {
      await sendWebResponse(res, fail(err));
      return;
    }
    await sendWebResponse(
      res,
      fail(new AppError(500, "INTERNAL", "Authentication service error.")),
    );
  }
}
