import { APIError } from "better-auth";
import { toNodeHandler } from "better-auth/node";
import type { Request as ExpressRequest, Response as ExpressResponse } from "express";
import { z } from "zod";
import {
  tryNormalizePhoneNumber,
  tryNormalizeStrictTenDigitPhone,
} from "@/domain/phone";
import { AppError } from "@/server/api/errors";
import { sendWebResponse, toWebRequest } from "@/server/api/express-adapter";
import { enforceRateLimit, getClientIp } from "@/server/api/rate-limit";
import { assertCsrfOrigin, fail } from "@/server/api/response";
import { getAuth, type HisaabAuth } from "@/server/auth/auth";
import { getCollections } from "@/server/db/collections";
import { isStrongPassword } from "@/validation/auth";

const RATE_LIMITED_AUTH_PATHS = new Set([
  "/api/auth/sign-in/email",
  "/api/auth/sign-in/identifier",
  "/api/auth/sign-up/email",
  "/api/auth/refresh",
  "/api/auth/email-otp/send-verification-otp",
  "/api/auth/email-otp/verify-email",
  "/api/auth/email-otp/request-password-reset",
  "/api/auth/forget-password/email-otp",
  "/api/auth/email-otp/reset-password",
  "/api/auth/password-reset/request",
  "/api/auth/password-reset/confirm",
]);

const identifierSignInSchema = z
  .object({
    identifier: z.string().trim().min(1, "Enter email or phone number."),
    password: z.string().min(1, "Enter your password."),
  })
  .strict();

const passwordResetRequestSchema = z
  .object({
    identifier: z
      .string()
      .trim()
      .min(1, "Enter your registered email address or 10-digit phone number."),
  })
  .strict();

const passwordResetConfirmSchema = z
  .object({
    identifier: z
      .string()
      .trim()
      .min(1, "Enter your registered email address or 10-digit phone number."),
    otp: z
      .string()
      .trim()
      .regex(/^\d{6}$/, "Enter the 6-digit reset code."),
    password: z.string().min(1, "Enter your new password."),
  })
  .strict();

async function resolveUserEmailByIdentifier(rawIdentifier: string): Promise<{
  found: boolean;
  kind: "email" | "phone";
  email: string | null;
  isDeleted: boolean;
}> {
  const rawId = rawIdentifier.trim();
  const { users } = await getCollections();

  if (rawId.includes("@")) {
    const email = rawId.toLowerCase();
    if (!z.string().email().safeParse(email).success) {
      throw AppError.validation(
        "Enter a valid email address or 10-digit phone number.",
        { field: "identifier" },
      );
    }
    const existing = await users.findOne(
      { email },
      { projection: { deletedAt: 1 } },
    );
    return {
      found: Boolean(existing && !existing.deletedAt),
      kind: "email",
      email,
      isDeleted: Boolean(existing?.deletedAt),
    };
  }

  const normalizedPhone =
    tryNormalizeStrictTenDigitPhone(rawId) ?? tryNormalizePhoneNumber(rawId);
  if (!normalizedPhone) {
    throw AppError.validation(
      "Enter a valid email address or 10-digit phone number.",
      { field: "identifier" },
    );
  }

  const rawDigits = rawId.replace(/\D/g, "");
  const candidatePhones = Array.from(
    new Set([
      normalizedPhone,
      rawId,
      ...(rawDigits.length === 10 ? [rawDigits] : []),
    ]),
  );
  const phoneUser = await users.findOne(
    {
      phone: { $in: candidatePhones },
      $or: [{ deletedAt: { $exists: false } }, { deletedAt: null }],
    },
    { projection: { email: 1 } },
  );

  return {
    found: Boolean(phoneUser?.email),
    kind: "phone",
    email: phoneUser?.email ? phoneUser.email.toLowerCase() : null,
    isDeleted: false,
  };
}

async function forwardAuthJson(
  auth: HisaabAuth,
  metaReq: Request,
  targetPath: string,
  payload: Record<string, unknown>,
): Promise<Response> {
  const targetUrl = new URL(targetPath, metaReq.url);
  const headers = new Headers(metaReq.headers);
  headers.delete("content-length");
  headers.set("content-type", "application/json");

  return auth.handler(
    new Request(targetUrl.toString(), {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    }),
  );
}

async function readExpressJsonBody(req: ExpressRequest): Promise<unknown> {
  let raw: string;
  if (Buffer.isBuffer(req.body)) {
    raw = req.body.toString("utf8");
  } else {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    raw = Buffer.concat(chunks).toString("utf8");
  }
  if (!raw.trim()) {
    throw AppError.badRequest("Request body must be valid JSON.");
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw AppError.badRequest("Request body must be valid JSON.");
  }
}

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

    const rawPath = new URL(metaReq.url).pathname;
    const pathname =
      rawPath.length > 1 ? rawPath.replace(/\/+$/, "") : rawPath;
    if (RATE_LIMITED_AUTH_PATHS.has(pathname)) {
      const ip = getClientIp(metaReq);
      enforceRateLimit(`auth:${ip}:${pathname}`, 60, 60_000);
    }

    const auth = await getAuth();

    if (req.method === "POST" && pathname === "/api/auth/sign-in/identifier") {
      const rawBody = await readExpressJsonBody(req);
      const parsed = identifierSignInSchema.safeParse(rawBody);
      if (!parsed.success) {
        throw AppError.validation(
          parsed.error.issues[0]?.message ??
            "Enter both email/phone and password.",
        );
      }

      const resolved = await resolveUserEmailByIdentifier(parsed.data.identifier);
      if (resolved.kind === "email" && resolved.isDeleted) {
        throw AppError.unauthenticated("Invalid email or password.");
      }
      if (resolved.kind === "phone" && (!resolved.found || !resolved.email)) {
        throw AppError.unauthenticated("Invalid phone number or password.");
      }

      const authRes = await forwardAuthJson(
        auth,
        metaReq,
        "/api/auth/sign-in/email",
        {
          email: resolved.email!,
          password: parsed.data.password,
        },
      );

      if (authRes.status === 403) {
        const text = await authRes.text();
        let code: string | undefined;
        let msg = "Please verify your email first.";
        try {
          const j = JSON.parse(text) as { code?: string; message?: string };
          code = j.code;
          if (j.message) msg = j.message;
        } catch {
          // fall back to generic message
        }
        if (code === "EMAIL_NOT_VERIFIED" || msg.toLowerCase().includes("verify")) {
          await sendWebResponse(
            res,
            fail(
              new AppError(403, "FORBIDDEN", msg, {
                betterAuthCode: "EMAIL_NOT_VERIFIED",
                unverifiedEmail: resolved.email!,
              }),
            ),
          );
          return;
        }
        await sendWebResponse(
          res,
          new Response(text, {
            status: authRes.status,
            headers: authRes.headers,
          }),
        );
        return;
      }

      await sendWebResponse(res, authRes);
      return;
    }

    if (req.method === "POST" && pathname === "/api/auth/password-reset/request") {
      const rawBody = await readExpressJsonBody(req);
      const parsed = passwordResetRequestSchema.safeParse(rawBody);
      if (!parsed.success) {
        throw AppError.validation(
          parsed.error.issues[0]?.message ??
            "Enter your registered email address or 10-digit phone number.",
          { field: "identifier" },
        );
      }

      const resolved = await resolveUserEmailByIdentifier(parsed.data.identifier);
      if (!resolved.found || !resolved.email) {
        res.status(200).json({ success: true });
        return;
      }

      const authRes = await forwardAuthJson(
        auth,
        metaReq,
        "/api/auth/email-otp/request-password-reset",
        { email: resolved.email },
      );
      await sendWebResponse(res, authRes);
      return;
    }

    if (req.method === "POST" && pathname === "/api/auth/password-reset/confirm") {
      const rawBody = await readExpressJsonBody(req);
      const parsed = passwordResetConfirmSchema.safeParse(rawBody);
      if (!parsed.success) {
        throw AppError.validation(
          parsed.error.issues[0]?.message ??
            "Provide identifier, 6-digit OTP code, and new password.",
        );
      }

      if (!isStrongPassword(parsed.data.password)) {
        throw AppError.validation(
          "Password must be at least 10 characters and not a commonly used password.",
          { field: "password" },
        );
      }

      const resolved = await resolveUserEmailByIdentifier(parsed.data.identifier);
      if (!resolved.found || !resolved.email) {
        throw AppError.validation("Invalid or expired reset code.", {
          field: "otp",
        });
      }

      const authRes = await forwardAuthJson(
        auth,
        metaReq,
        "/api/auth/email-otp/reset-password",
        {
          email: resolved.email,
          otp: parsed.data.otp,
          password: parsed.data.password,
        },
      );
      await sendWebResponse(res, authRes);
      return;
    }

    await toNodeHandler(auth)(req, res);
  } catch (err) {
    if (err instanceof AppError) {
      await sendWebResponse(res, fail(err));
      return;
    }
    if (err instanceof APIError) {
      await sendWebResponse(
        res,
        Response.json(
          {
            code: err.body?.code ?? "AUTH_ERROR",
            message: err.message || "Authentication failed.",
          },
          { status: err.statusCode },
        ),
      );
      return;
    }
    await sendWebResponse(
      res,
      fail(new AppError(500, "INTERNAL", "Authentication service error.")),
    );
  }
}
