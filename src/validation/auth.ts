import { z } from "zod";
import { tryNormalizePhoneNumber } from "@/domain/phone";
import { AppError } from "@/server/api/errors";
import { UserDoc } from "@/server/db/collections";

export const COMMON_PASSWORDS = new Set([
  "1234567890",
  "12345678901",
  "123456789012",
  "password123",
  "password1234",
  "qwerty12345",
  "qwertyuiop",
  "letmein1234",
  "admin123456",
  "welcome1234",
  "india123456",
  "hisaab12345",
  "iloveyou123",
  "abcdefghij",
  "0000000000",
]);

export function isStrongPassword(password: string): boolean {
  if (password.length < 10 || password.length > 128) return false;
  if (COMMON_PASSWORDS.has(password.toLowerCase())) return false;
  return true;
}

export function assertValidTimezone(tz: string): string {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return tz;
  } catch {
    throw AppError.validation("Invalid IANA timezone identifier.", {
      field: "timezone",
    });
  }
}

export const updateProfileSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(2, "Name must be at least 2 characters.")
      .max(60, "Name must be at most 60 characters.")
      .optional(),
    phone: z
      .union([
        z
          .string()
          .trim()
          .transform((val, ctx) => {
            if (val === "") return null;
            const normalized = tryNormalizePhoneNumber(val);
            if (!normalized) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message:
                  "Enter a valid mobile number (e.g. 9876543210 or +91 9876543210).",
              });
              return z.NEVER;
            }
            return normalized;
          }),
        z.null(),
      ])
      .optional(),
    theme: z.enum(["light", "dark", "system"]).optional(),
    timezone: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .transform((tz) => assertValidTimezone(tz))
      .optional(),
  })
  .strict()
  .refine(
    (data) =>
      data.name !== undefined ||
      data.phone !== undefined ||
      data.theme !== undefined ||
      data.timezone !== undefined,
    { message: "Provide at least one profile field to update." },
  );

export const searchUserByPhoneQuerySchema = z
  .object({
    phone: z
      .string()
      .trim()
      .min(1, "Phone number is required.")
      .max(32, "Phone number is too long.")
      .transform((val, ctx) => {
        const normalized = tryNormalizePhoneNumber(val);
        if (!normalized) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              "Enter a valid mobile number (e.g. 9876543210 or +91 9876543210).",
          });
          return z.NEVER;
        }
        return normalized;
      }),
  })
  .strict();

export const deleteAccountSchema = z
  .object({
    password: z.string().min(1, "Password is required."),
    confirmation: z.literal("DELETE", {
      errorMap: () => ({ message: 'Type "DELETE" to confirm.' }),
    }),
  })
  .strict();

export type UpdateProfileInput = z.infer<typeof updateProfileSchema>;
export type SearchUserByPhoneQuery = z.infer<
  typeof searchUserByPhoneQuerySchema
>;
export type DeleteAccountInput = z.infer<typeof deleteAccountSchema>;

export interface UserDto {
  id: string;
  name: string;
  email: string;
  phone: string | null;
  emailVerified: boolean;
  timezone: string;
  theme: "light" | "dark" | "system";
  currency: string;
  createdAt: string;
  updatedAt: string;
}

export interface UserPhoneSearchResultDto {
  found: boolean;
  isSelf: boolean;
  user: {
    id: string;
    name: string;
  } | null;
  guest: {
    id: string;
    defaultName: string;
  } | null;
  savedContactName: string | null;
}

export function toUserDto(doc: UserDoc): UserDto {
  return {
    id: doc._id.toHexString(),
    name: doc.name,
    email: doc.email,
    phone: doc.phone ?? null,
    emailVerified: doc.emailVerified,
    timezone: doc.timezone ?? "Asia/Kolkata",
    theme: doc.theme ?? "light",
    currency: doc.currency ?? "INR",
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
  };
}
