import { z } from "zod";
import { MAX_PAISE, MIN_PAISE } from "@/domain/money";
import { isValidCalendarDate, isValidYearMonth } from "@/lib/dates";
import {
  CategoryDoc,
  PersonalTransactionDoc,
  TransactionKind,
} from "@/server/db/collections";

export const transactionKindSchema = z.enum(["expense", "income"]);

export const objectIdStringSchema = z
  .string()
  .trim()
  .regex(/^[0-9a-fA-F]{24}$/, "Invalid identifier format.");

const HEX_COLOR_REGEX = /^#[0-9A-Fa-f]{6}$/;

export const paiseAmountSchema = z
  .number()
  .int("Amount must be an integer in paise.")
  .min(MIN_PAISE, `Amount must be at least ${MIN_PAISE} paise.`)
  .max(MAX_PAISE, `Amount must be at most ${MAX_PAISE} paise.`);

export const createCategorySchema = z
  .object({
    kind: transactionKindSchema,
    name: z
      .string()
      .trim()
      .min(1, "Category name is required.")
      .max(40, "Category name must be at most 40 characters."),
    icon: z.string().trim().min(1).max(40).default("tag"),
    color: z
      .string()
      .trim()
      .regex(HEX_COLOR_REGEX, "Color must be a 6-digit hex code like #6741C8.")
      .default("#6741C8"),
    sortOrder: z.number().int().min(0).max(10000).optional(),
  })
  .strict();

export const updateCategorySchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1, "Category name is required.")
      .max(40, "Category name must be at most 40 characters.")
      .optional(),
    icon: z.string().trim().min(1).max(40).optional(),
    color: z
      .string()
      .trim()
      .regex(HEX_COLOR_REGEX, "Color must be a 6-digit hex code like #6741C8.")
      .optional(),
    sortOrder: z.number().int().min(0).max(10000).optional(),
  })
  .strict()
  .refine(
    (d) =>
      d.name !== undefined ||
      d.icon !== undefined ||
      d.color !== undefined ||
      d.sortOrder !== undefined,
    { message: "Provide at least one category field to update." },
  );

export const archiveCategorySchema = z
  .object({
    archived: z.boolean(),
  })
  .strict();

export const listCategoriesQuerySchema = z
  .object({
    kind: transactionKindSchema.optional(),
    includeArchived: z
      .enum(["true", "false"])
      .optional()
      .transform((v) => v === "true"),
  })
  .strict();

export const createPersonalTransactionSchema = z
  .object({
    kind: transactionKindSchema,
    amountPaise: paiseAmountSchema,
    categoryId: objectIdStringSchema,
    txnDate: z
      .string()
      .trim()
      .refine(isValidCalendarDate, "Invalid YYYY-MM-DD calendar date."),
    note: z
      .string()
      .trim()
      .max(240, "Note must be at most 240 characters.")
      .optional()
      .default(""),
  })
  .strict();

export const updatePersonalTransactionSchema = z
  .object({
    kind: transactionKindSchema.optional(),
    amountPaise: paiseAmountSchema.optional(),
    categoryId: objectIdStringSchema.optional(),
    txnDate: z
      .string()
      .trim()
      .refine(isValidCalendarDate, "Invalid YYYY-MM-DD calendar date.")
      .optional(),
    note: z
      .string()
      .trim()
      .max(240, "Note must be at most 240 characters.")
      .optional(),
  })
  .strict()
  .refine(
    (d) =>
      d.kind !== undefined ||
      d.amountPaise !== undefined ||
      d.categoryId !== undefined ||
      d.txnDate !== undefined ||
      d.note !== undefined,
    { message: "Provide at least one transaction field to update." },
  );

export const listPersonalTransactionsQuerySchema = z
  .object({
    kind: transactionKindSchema.optional(),
    categoryId: objectIdStringSchema.optional(),
    month: z
      .string()
      .trim()
      .refine(isValidYearMonth, "Invalid YYYY-MM month.")
      .optional(),
    startDate: z
      .string()
      .trim()
      .refine(isValidCalendarDate, "Invalid YYYY-MM-DD calendar date.")
      .optional(),
    endDate: z
      .string()
      .trim()
      .refine(isValidCalendarDate, "Invalid YYYY-MM-DD calendar date.")
      .optional(),
    q: z
      .string()
      .trim()
      .max(80, "Search query must be at most 80 characters.")
      .optional()
      .transform((v) => (v && v.length > 0 ? v : undefined)),
    cursor: z.string().trim().min(1).max(200).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional().default(30),
  })
  .strict()
  .refine((d) => !(d.month && (d.startDate || d.endDate)), {
    message: "Cannot combine 'month' with 'startDate' or 'endDate'.",
  })
  .refine((d) => !(d.startDate && d.endDate && d.startDate > d.endDate), {
    message: "'startDate' cannot be after 'endDate'.",
  });

export const personalSummaryQuerySchema = z
  .object({
    month: z
      .string()
      .trim()
      .refine(isValidYearMonth, "Invalid YYYY-MM month.")
      .optional(),
    startDate: z
      .string()
      .trim()
      .refine(isValidCalendarDate, "Invalid YYYY-MM-DD calendar date.")
      .optional(),
    endDate: z
      .string()
      .trim()
      .refine(isValidCalendarDate, "Invalid YYYY-MM-DD calendar date.")
      .optional(),
    kind: transactionKindSchema.optional(),
  })
  .strict()
  .refine((d) => !(d.month && (d.startDate || d.endDate)), {
    message: "Cannot combine 'month' with 'startDate' or 'endDate'.",
  })
  .refine((d) => !(d.startDate && d.endDate && d.startDate > d.endDate), {
    message: "'startDate' cannot be after 'endDate'.",
  });

export type CreateCategoryInput = z.infer<typeof createCategorySchema>;
export type CreateCategoryPayload = z.input<typeof createCategorySchema>;
export type UpdateCategoryInput = z.infer<typeof updateCategorySchema>;
export type ArchiveCategoryInput = z.infer<typeof archiveCategorySchema>;
export type ListCategoriesQuery = z.infer<typeof listCategoriesQuerySchema>;
export type ListCategoriesParams = z.input<typeof listCategoriesQuerySchema>;

export type CreatePersonalTransactionInput = z.infer<
  typeof createPersonalTransactionSchema
>;
export type CreatePersonalTransactionPayload = z.input<
  typeof createPersonalTransactionSchema
>;
export type UpdatePersonalTransactionInput = z.infer<
  typeof updatePersonalTransactionSchema
>;
export type ListPersonalTransactionsQuery = z.infer<
  typeof listPersonalTransactionsQuerySchema
>;
export type ListPersonalTransactionsParams = z.input<
  typeof listPersonalTransactionsQuerySchema
>;
export type PersonalSummaryQuery = z.infer<typeof personalSummaryQuerySchema>;

export interface CategoryDto {
  id: string;
  isSystem: boolean;
  kind: TransactionKind;
  name: string;
  icon: string;
  color: string;
  sortOrder: number;
  archivedAt: string | null;
  createdAt: string;
}

export interface PersonalTransactionCategoryRefDto {
  id: string;
  name: string;
  icon: string;
  color: string;
  isSystem: boolean;
}

export interface PersonalTransactionDto {
  id: string;
  kind: TransactionKind;
  amountPaise: number;
  categoryId: string;
  category: PersonalTransactionCategoryRefDto | null;
  txnDate: string;
  note: string;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export interface PersonalTransactionSummaryDto {
  count: number;
  incomePaise: number;
  expensePaise: number;
  netPaise: number;
}

export interface PersonalTransactionsPageDto {
  items: PersonalTransactionDto[];
  summary: PersonalTransactionSummaryDto;
}

export interface PersonalCategoryBreakdownItemDto {
  categoryId: string;
  kind: TransactionKind;
  name: string;
  icon: string;
  color: string;
  totalPaise: number;
  count: number;
}

export interface PersonalTransactionsSummaryReportDto {
  period: {
    month: string | null;
    startDate: string | null;
    endDate: string | null;
  };
  count: number;
  incomePaise: number;
  expensePaise: number;
  netPaise: number;
  byCategory: PersonalCategoryBreakdownItemDto[];
}

export function toCategoryDto(doc: CategoryDoc): CategoryDto {
  return {
    id: doc._id.toHexString(),
    isSystem: doc.userId === null,
    kind: doc.kind,
    name: doc.name,
    icon: doc.icon,
    color: doc.color,
    sortOrder: doc.sortOrder,
    archivedAt: doc.archivedAt ? doc.archivedAt.toISOString() : null,
    createdAt: doc.createdAt.toISOString(),
  };
}

export function toPersonalTransactionDto(
  doc: PersonalTransactionDoc,
  category?: CategoryDoc | null,
): PersonalTransactionDto {
  return {
    id: doc._id.toHexString(),
    kind: doc.kind,
    amountPaise: doc.amountPaise,
    categoryId: doc.categoryId.toHexString(),
    category: category
      ? {
          id: category._id.toHexString(),
          name: category.name,
          icon: category.icon,
          color: category.color,
          isSystem: category.userId === null,
        }
      : null,
    txnDate: doc.txnDate,
    note: doc.note,
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
    deletedAt: doc.deletedAt ? doc.deletedAt.toISOString() : null,
  };
}
