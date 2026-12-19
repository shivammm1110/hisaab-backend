import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

/**
 * Loads .env and .env.local without overwriting variables already set in the process environment.
 */
export function loadEnvFiles(cwd = process.cwd()): void {
  const initialEnv = { ...process.env };

  for (const filename of [".env", ".env.local"]) {
    const filePath = path.join(cwd, filename);
    if (fs.existsSync(filePath)) {
      process.loadEnvFile(filePath);
    }
  }

  for (const [key, value] of Object.entries(initialEnv)) {
    if (value !== undefined) {
      process.env[key] = value;
    }
  }
}

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  HOST: z.string().min(1).default("0.0.0.0"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  MONGODB_URI: z.string().min(1).optional(),
  MONGODB_DB_NAME: z.string().min(1).default("hisaab"),
  BETTER_AUTH_SECRET: z.string().min(16).optional(),
  BETTER_AUTH_URL: z.string().url().default("http://localhost:3000"),
  APP_ORIGIN: z.string().default("http://localhost:3000"),
  RESEND_API_KEY: z.string().optional(),
  SMTP_FROM: z.string().default("Hisaab <no-reply@hisaab.local>"),
  DEV_SKIP_EMAIL_VERIFICATION: z.enum(["true", "false"]).optional(),
  ALLOW_TEST_OTP: z.enum(["true", "false"]).optional(),
  ACCESS_SESSION_TTL_SECONDS: z.coerce
    .number()
    .int()
    .min(5)
    .max(2592000)
    .default(900),
  REFRESH_TOKEN_TTL_SECONDS: z.coerce
    .number()
    .int()
    .min(60)
    .max(7776000)
    .default(2592000),
});

export type AppEnv = {
  nodeEnv: "development" | "test" | "production";
  host: string;
  port: number;
  mongodbUri: string;
  mongodbDbName: string;
  betterAuthSecret: string;
  betterAuthUrl: string;
  allowedOrigins: string[];
  resendApiKey?: string;
  smtpFrom: string;
  devSkipEmailVerification: boolean;
  allowTestOtp: boolean;
  accessSessionTtlSeconds: number;
  refreshTokenTtlSeconds: number;
};

let cachedEnv: AppEnv | null = null;

export function getEnv(): AppEnv {
  if (cachedEnv && process.env.NODE_ENV !== "test") {
    return cachedEnv;
  }

  const parsed = envSchema.parse(process.env);
  const isProd = parsed.NODE_ENV === "production";

  const mongodbUri =
    parsed.MONGODB_URI ??
    (isProd
      ? (() => {
          throw new Error("MONGODB_URI is required in production");
        })()
      : "mongodb://127.0.0.1:27017/hisaab?replicaSet=rs0");

  const betterAuthSecret =
    parsed.BETTER_AUTH_SECRET ??
    (isProd
      ? (() => {
          throw new Error("BETTER_AUTH_SECRET is required in production");
        })()
      : "dev-only-hisaab-secret-change-in-production-2026");

  const allowedOrigins = parsed.APP_ORIGIN.split(",")
    .map((o) => o.trim())
    .filter(Boolean);

  const devSkipEmailVerification =
    parsed.NODE_ENV === "development" &&
    parsed.DEV_SKIP_EMAIL_VERIFICATION === "true";

  const allowTestOtp =
    parsed.NODE_ENV === "test" || parsed.ALLOW_TEST_OTP === "true";

  cachedEnv = {
    nodeEnv: parsed.NODE_ENV,
    host: parsed.HOST,
    port: parsed.PORT,
    mongodbUri,
    mongodbDbName: parsed.MONGODB_DB_NAME,
    betterAuthSecret,
    betterAuthUrl: parsed.BETTER_AUTH_URL,
    allowedOrigins,
    resendApiKey: parsed.RESEND_API_KEY || undefined,
    smtpFrom: parsed.SMTP_FROM,
    devSkipEmailVerification,
    allowTestOtp,
    accessSessionTtlSeconds: parsed.ACCESS_SESSION_TTL_SECONDS,
    refreshTokenTtlSeconds: parsed.REFRESH_TOKEN_TTL_SECONDS,
  };

  return cachedEnv;
}

export function resetEnvCache(): void {
  cachedEnv = null;
}
