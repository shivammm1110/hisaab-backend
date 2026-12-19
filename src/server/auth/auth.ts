import crypto from "node:crypto";
import { betterAuth, APIError, type BetterAuthPlugin } from "better-auth";
import { mongodbAdapter } from "better-auth/adapters/mongodb";
import { createAuthEndpoint, createAuthMiddleware } from "better-auth/api";
import { deleteSessionCookie, setSessionCookie } from "better-auth/cookies";
import { emailOTP } from "better-auth/plugins";
import type { Db } from "mongodb";
import { z } from "zod";
import { tryNormalizePhoneNumber, tryNormalizeStrictTenDigitPhone } from "@/domain/phone";
import { getEnv } from "@/lib/env";
import {
  extractRefreshTokenFromHeaders,
  getRefreshCookieAttributes,
  getRefreshCookieName,
  refreshTokenService,
} from "@/server/auth/refresh-token.service";
import { getDb, getMongoClient } from "@/server/db/client";
import { UserDoc, parseObjectId } from "@/server/db/collections";
import { sendTransactionalEmail } from "@/server/email/mailer";
import { guestLinkService } from "@/server/services/guest-link.service";
import { isStrongPassword } from "@/validation/auth";

const TEST_OTP_CODE = "000000";
const OTP_ALLOWED_ATTEMPTS = 5;

function resolveOtpTypeForPath(
  reqPath: string,
  body: Record<string, unknown>,
): string | null {
  switch (reqPath) {
    case "/email-otp/verify-email":
      return "email-verification";
    case "/email-otp/reset-password":
    case "/forget-password/email-otp":
      return "forget-password";
    case "/sign-in/email-otp":
      return "sign-in";
    case "/email-otp/check-verification-otp": {
      const t = typeof body.type === "string" ? body.type : "";
      return t === "email-verification" ||
        t === "forget-password" ||
        t === "sign-in"
        ? t
        : null;
    }
    default:
      return null;
  }
}

async function applyTestOtpOverrideIfAllowed(
  db: Db,
  reqPath: string,
  body: Record<string, unknown> | undefined,
): Promise<void> {
  if (!getEnv().allowTestOtp) return;
  if (!body || body.otp !== TEST_OTP_CODE || typeof body.email !== "string") {
    return;
  }

  const otpType = resolveOtpTypeForPath(reqPath, body);
  if (!otpType) return;

  const cleanEmail = body.email.trim().toLowerCase();
  if (!cleanEmail) return;

  const identifier = `${otpType}-otp-${cleanEmail}`;
  const existing = await db
    .collection<{ value: string; expiresAt: Date }>("verifications")
    .findOne({ identifier, expiresAt: { $gt: new Date() } });
  if (!existing || typeof existing.value !== "string") return;

  const lastColon = existing.value.lastIndexOf(":");
  const attemptsRaw = lastColon >= 0 ? existing.value.slice(lastColon + 1) : "0";
  const usedAttempts = Number.parseInt(attemptsRaw || "0", 10);
  if (Number.isNaN(usedAttempts) || usedAttempts >= OTP_ALLOWED_ATTEMPTS) {
    return;
  }

  const testHash = crypto
    .createHash("sha256")
    .update(TEST_OTP_CODE)
    .digest("base64url");
  await db
    .collection("verifications")
    .updateOne(
      { _id: existing._id },
      { $set: { value: `${testHash}:${usedAttempts}` } },
    );
}

async function createAuthInstance() {
  const env = getEnv();
  const client = await getMongoClient();
  const db = await getDb();

  // Track background field index promises started synchronously/microtask by @better-auth/mongo-adapter
  // so no MongoDB catalog changes race with the first signup/auth transaction.
  const initIndexPromises: Promise<unknown>[] = [];
  let trackingInitIndexes = true;
  const initAwareDb = new Proxy(db, {
    get(target, prop) {
      if (prop === "collection") {
        return (name: string) => {
          const col = target.collection(name);
          if (!trackingInitIndexes) return col;
          return new Proxy(col, {
            get(colTarget, colProp) {
              if (colProp === "createIndex") {
                return (...args: Parameters<typeof col.createIndex>) => {
                  const promise = colTarget.createIndex(...args);
                  initIndexPromises.push(promise);
                  return promise;
                };
              }
              const val = Reflect.get(colTarget, colProp, colTarget);
              return typeof val === "function" ? val.bind(colTarget) : val;
            },
          });
        };
      }
      const val = Reflect.get(target, prop, target);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });

  const auth = betterAuth({
    secret: env.betterAuthSecret,
    baseURL: env.betterAuthUrl,
    trustedOrigins: [
      ...env.allowedOrigins,
      "hisaab://app",
      ...(env.nodeEnv !== "production"
        ? ["http://localhost:*", "http://127.0.0.1:*"]
        : []),
    ],
    database: mongodbAdapter(initAwareDb as unknown as Db, {
      client,
      usePlural: true,
    }),
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 10,
      maxPasswordLength: 128,
      requireEmailVerification: !env.devSkipEmailVerification,
      autoSignIn: true,
      async onPasswordReset({ user }) {
        await refreshTokenService.revokeAllForUser(
          parseObjectId(user.id, "userId"),
          { clearSessions: true },
        );
      },
    },
    emailVerification: {
      sendOnSignUp: !env.devSkipEmailVerification,
      autoSignInAfterVerification: true,
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user) => {
            const rawPhone =
              typeof user.phone === "string" ? user.phone.trim() : "";
            const normalizedPhone =
              rawPhone.length > 0 ? tryNormalizePhoneNumber(rawPhone) : null;
            return {
              data: {
                ...user,
                ...(normalizedPhone !== null ? { phone: normalizedPhone } : {}),
                ...(env.devSkipEmailVerification ? { emailVerified: true } : {}),
              },
            };
          },
          after: async (user) => {
            if (env.devSkipEmailVerification && user.emailVerified && user.id) {
              await guestLinkService.linkVerifiedUserAccount(
                parseObjectId(user.id, "userId"),
              );
            }
          },
        },
      },
    },
    session: {
      expiresIn: env.accessSessionTtlSeconds,
      updateAge: env.accessSessionTtlSeconds,
      cookieCache: {
        enabled: false,
      },
    },
    // Auth endpoints enforce 60 req/60s per client IP in `auth.routes.ts`;
    // keep Better Auth's stricter built-in 3 req/10s limiter disabled.
    rateLimit: {
      enabled: false,
    },
    advanced: {
      useSecureCookies: env.nodeEnv === "production",
      ipAddress: {
        ipAddressHeaders: [
          "cf-connecting-ip",
          "true-client-ip",
          "x-forwarded-for",
          "x-real-ip",
        ],
      },
      defaultCookieAttributes: {
        httpOnly: true,
        sameSite: "lax",
        secure: env.nodeEnv === "production",
      },
    },
    user: {
      additionalFields: {
        timezone: {
          type: "string",
          required: false,
          defaultValue: "Asia/Kolkata",
        },
        theme: {
          type: "string",
          required: false,
          defaultValue: "light",
        },
        currency: {
          type: "string",
          required: false,
          defaultValue: "INR",
        },
        phone: {
          type: "string",
          required: false,
        },
        phoneVerifiedAt: {
          type: "date",
          required: false,
        },
        deletedAt: {
          type: "date",
          required: false,
        },
      },
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        const body = ctx.body as Record<string, unknown> | undefined;
        // Enforce common-password blocklist on sign-up, password reset, and change-password
        if (
          ctx.path === "/sign-up/email" ||
          ctx.path === "/email-otp/reset-password" ||
          ctx.path === "/change-password"
        ) {
          const pw =
            typeof body?.password === "string"
              ? body.password
              : typeof body?.newPassword === "string"
                ? body.newPassword
                : null;
          if (pw !== null && !isStrongPassword(pw)) {
            throw new APIError("BAD_REQUEST", {
              message:
                "Password must be at least 10 characters and not a commonly used password.",
            });
          }
        }

        // Require & enforce unique 10-digit phone number + unique email on sign-up
        if (ctx.path === "/sign-up/email" && body) {
          const normalizedEmail =
            typeof body.email === "string"
              ? body.email.trim().toLowerCase()
              : null;

          if (typeof body.phone !== "string" || body.phone.trim().length === 0) {
            throw new APIError("BAD_REQUEST", {
              message: "Phone number is required. Enter a 10-digit phone number.",
            });
          }

          const normalizedPhone = tryNormalizeStrictTenDigitPhone(body.phone);
          if (!normalizedPhone) {
            throw new APIError("BAD_REQUEST", {
              message: "Phone number must be exactly 10 digits.",
            });
          }
          body.phone = normalizedPhone;

          const [existingEmailUser, existingPhoneUser] = await Promise.all([
            normalizedEmail
              ? db.collection("users").findOne(
                  {
                    email: normalizedEmail,
                    $or: [
                      { deletedAt: { $exists: false } },
                      { deletedAt: null },
                    ],
                  },
                  { projection: { _id: 1 } },
                )
              : null,
            db.collection("users").findOne(
              {
                phone: normalizedPhone,
                $or: [
                  { deletedAt: { $exists: false } },
                  { deletedAt: null },
                ],
              },
              { projection: { _id: 1 } },
            ),
          ]);

          if (existingEmailUser && existingPhoneUser) {
            throw new APIError("BAD_REQUEST", {
              message:
                "An account with this email and phone number already exists. Please try another email and phone number.",
            });
          }
          if (existingEmailUser) {
            throw new APIError("BAD_REQUEST", {
              message:
                "An account with this email already exists. Please try another email.",
            });
          }
          if (existingPhoneUser) {
            throw new APIError("BAD_REQUEST", {
              message:
                "An account with this phone number already exists. Please try another phone number.",
            });
          }
        }

        // Reject sign-in attempts for deleted accounts
        if (ctx.path === "/sign-in/email" && typeof body?.email === "string") {
          const normalizedEmail = body.email.trim().toLowerCase();
          const existing = await db.collection("users").findOne(
            { email: normalizedEmail },
            { projection: { deletedAt: 1 } },
          );
          if (existing?.deletedAt) {
            throw new APIError("UNAUTHORIZED", {
              message: "Invalid email or password.",
            });
          }
        }

        // In test mode (NODE_ENV=test or ALLOW_TEST_OTP=true), accept "000000" alongside real OTPs
        await applyTestOtpOverrideIfAllowed(db, ctx.path, body);
      }),
      after: createAuthMiddleware(async (ctx) => {
        if (ctx.path === "/email-otp/verify-email") {
          const body = ctx.body as Record<string, unknown> | undefined;
          const email =
            typeof body?.email === "string"
              ? body.email.trim().toLowerCase()
              : "";
          if (email) {
            const verifiedUser = await db
              .collection<UserDoc>("users")
              .findOne(
                {
                  email,
                  emailVerified: true,
                  $or: [{ deletedAt: { $exists: false } }, { deletedAt: null }],
                },
                { projection: { _id: 1 } },
              );
            if (verifiedUser) {
              await guestLinkService.linkVerifiedUserAccount(verifiedUser._id);
            }
          }
        }
      }),
    },
    plugins: [
      emailOTP({
        otpLength: 6,
        expiresIn: 600, // 10-minute expiry (Section B M1)
        allowedAttempts: OTP_ALLOWED_ATTEMPTS, // 5 attempts (Section B M1)
        storeOTP: "hashed",
        sendVerificationOnSignUp: !env.devSkipEmailVerification,
        overrideDefaultEmailVerification: true,
        rateLimit: {
          window: 60,
          max: 5,
        },
        async sendVerificationOTP({ email, otp, type }) {
          const subject =
            type === "forget-password"
              ? "Your Hisaab password reset code"
              : "Verify your Hisaab email";
          await sendTransactionalEmail({
            to: email,
            subject,
            text: `Your 6-digit Hisaab code is ${otp}. It expires in 10 minutes.`,
            otp,
          });
        },
      }),
      {
        id: "hisaab-refresh-token",
        endpoints: {
          refreshSessionToken: createAuthEndpoint(
            "/refresh",
            {
              method: "POST",
              body: z
                .object({
                  refreshToken: z.string().trim().min(1).optional(),
                })
                .optional(),
            },
            async (ctx) => {
              const curEnv = getEnv();
              const isProd = curEnv.nodeEnv === "production";
              const cookieName = getRefreshCookieName(isProd);
              const rawRefresh = extractRefreshTokenFromHeaders(
                ctx.headers ?? ctx.request?.headers,
                ctx.body?.refreshToken,
              );

              const clearAuthCookies = () => {
                deleteSessionCookie(ctx);
                ctx.setCookie(cookieName, "", {
                  ...getRefreshCookieAttributes(isProd, 0),
                  maxAge: 0,
                });
              };

              if (!rawRefresh) {
                clearAuthCookies();
                throw new APIError("UNAUTHORIZED", {
                  code: "REFRESH_TOKEN_MISSING",
                  message: "Refresh token is required. Please sign in again.",
                });
              }

              const consumed =
                await refreshTokenService.consumeForRotation(rawRefresh);
              if (consumed.status !== "ok") {
                clearAuthCookies();
                throw new APIError("UNAUTHORIZED", {
                  code:
                    consumed.status === "reused"
                      ? "REFRESH_TOKEN_REUSED"
                      : "REFRESH_TOKEN_INVALID",
                  message:
                    consumed.status === "reused"
                      ? "Refresh token reuse detected. Please sign in again."
                      : "Refresh token is invalid or expired. Please sign in again.",
                });
              }

              const baUser = await ctx.context.internalAdapter.findUserById(
                consumed.user._id.toHexString(),
              );
              if (!baUser) {
                clearAuthCookies();
                throw new APIError("UNAUTHORIZED", {
                  code: "USER_NOT_FOUND",
                  message: "User account not found.",
                });
              }

              const newSession =
                await ctx.context.internalAdapter.createSession(baUser.id);
              await setSessionCookie(ctx, {
                session: newSession,
                user: baUser,
              });

              const rotated = await refreshTokenService.finalizeRotation({
                oldTokenDoc: consumed.doc,
                newSessionId: parseObjectId(newSession.id, "sessionId"),
                ipAddress: ctx.headers?.get("x-forwarded-for") ?? null,
                userAgent: ctx.headers?.get("user-agent") ?? null,
              });

              ctx.setCookie(
                cookieName,
                rotated.rawToken,
                getRefreshCookieAttributes(
                  isProd,
                  curEnv.refreshTokenTtlSeconds,
                ),
              );

              return ctx.json({
                status: true,
                accessExpiresAt: newSession.expiresAt.toISOString(),
                refreshExpiresAt: rotated.doc.expiresAt.toISOString(),
              });
            },
          ),
        },
        hooks: {
          after: [
            {
              matcher(context) {
                const p = context.path ?? "";
                return (
                  p === "/sign-in/email" ||
                  p === "/sign-in/email-otp" ||
                  p === "/email-otp/verify-email" ||
                  p === "/sign-up/email"
                );
              },
              handler: createAuthMiddleware(async (ctx) => {
                const created = ctx.context.newSession;
                if (!created?.session?.id || !created?.user?.id) {
                  return;
                }
                const curEnv = getEnv();
                const isProd = curEnv.nodeEnv === "production";
                const cookieName = getRefreshCookieName(isProd);
                const issued = await refreshTokenService.issueForSession({
                  userId: parseObjectId(created.user.id, "userId"),
                  sessionId: parseObjectId(created.session.id, "sessionId"),
                  ipAddress: ctx.headers?.get("x-forwarded-for") ?? null,
                  userAgent: ctx.headers?.get("user-agent") ?? null,
                });
                ctx.setCookie(
                  cookieName,
                  issued.rawToken,
                  getRefreshCookieAttributes(
                    isProd,
                    curEnv.refreshTokenTtlSeconds,
                  ),
                );
              }),
            },
            {
              matcher(context) {
                return context.path === "/sign-out";
              },
              handler: createAuthMiddleware(async (ctx) => {
                const curEnv = getEnv();
                const isProd = curEnv.nodeEnv === "production";
                const cookieName = getRefreshCookieName(isProd);
                const rawRefresh = extractRefreshTokenFromHeaders(
                  ctx.headers ?? ctx.request?.headers,
                );
                if (rawRefresh) {
                  await refreshTokenService.revokeByRawToken(rawRefresh);
                }
                ctx.setCookie(cookieName, "", {
                  ...getRefreshCookieAttributes(isProd, 0),
                  maxAge: 0,
                });
              }),
            },
          ],
        },
      } satisfies BetterAuthPlugin,
    ],
  });

  await Promise.resolve();
  trackingInitIndexes = false;
  if (initIndexPromises.length > 0) {
    await Promise.allSettled(initIndexPromises);
  }

  return auth;
}

export type HisaabAuth = Awaited<ReturnType<typeof createAuthInstance>>;

const globalForAuth = globalThis as unknown as {
  __hisaabAuthPromise?: Promise<HisaabAuth>;
};

export async function getAuth(): Promise<HisaabAuth> {
  if (!globalForAuth.__hisaabAuthPromise) {
    globalForAuth.__hisaabAuthPromise = createAuthInstance();
  }
  return globalForAuth.__hisaabAuthPromise;
}

export function resetAuthForTests(): void {
  globalForAuth.__hisaabAuthPromise = undefined;
}
