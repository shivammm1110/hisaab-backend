import { betterAuth, APIError } from "better-auth";
import { mongodbAdapter } from "better-auth/adapters/mongodb";
import { createAuthMiddleware } from "better-auth/api";
import { emailOTP } from "better-auth/plugins";
import type { Db } from "mongodb";
import { tryNormalizePhoneNumber } from "@/domain/phone";
import { getEnv } from "@/lib/env";
import { getDb, getMongoClient } from "@/server/db/client";
import { sendTransactionalEmail } from "@/server/email/mailer";
import { isStrongPassword } from "@/validation/auth";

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
        },
      },
    },
    session: {
      expiresIn: 60 * 60 * 24 * 30, // 30-day sliding expiry (Section B M1)
      updateAge: 60 * 60 * 24,
      cookieCache: {
        enabled: false,
      },
    },
    // Auth endpoints enforce per-IP sliding-window limits in `auth.routes.ts`;
    // disable Better Auth's built-in limiter (3 req/10s & shared proxy bucket in production).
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

        // Normalize & enforce unique phone number on sign-up when provided
        if (ctx.path === "/sign-up/email" && body && body.phone !== undefined && body.phone !== null) {
          if (typeof body.phone !== "string") {
            throw new APIError("BAD_REQUEST", {
              message: "Invalid mobile number format.",
            });
          }
          const rawPhone = body.phone.trim();
          if (rawPhone.length > 0) {
            const normalizedPhone = tryNormalizePhoneNumber(rawPhone);
            if (!normalizedPhone) {
              throw new APIError("BAD_REQUEST", {
                message:
                  "Enter a valid mobile number (e.g. 9876543210 or +91 9876543210).",
              });
            }
            const existingPhoneUser = await db.collection("users").findOne(
              {
                phone: normalizedPhone,
                $or: [{ deletedAt: { $exists: false } }, { deletedAt: null }],
              },
              { projection: { _id: 1 } },
            );
            if (existingPhoneUser) {
              throw new APIError("BAD_REQUEST", {
                message: "An account with this phone number already exists.",
              });
            }
            body.phone = normalizedPhone;
          } else {
            delete body.phone;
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
      }),
    },
    plugins: [
      emailOTP({
        otpLength: 6,
        expiresIn: 600, // 10-minute expiry (Section B M1)
        allowedAttempts: 5, // 5 attempts (Section B M1)
        storeOTP: "hashed",
        sendVerificationOnSignUp: !env.devSkipEmailVerification,
        overrideDefaultEmailVerification: true,
        rateLimit: {
          window: 60, // 60-second resend cooldown (Section B M1)
          max: 1,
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
