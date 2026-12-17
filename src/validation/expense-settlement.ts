import { z } from "zod";
import { ComputedMemberBalance } from "@/domain/balance";
import { MAX_PAISE } from "@/domain/money";
import { SettlementPlanStep } from "@/domain/settlement";
import { isValidCalendarDate, isValidYearMonth } from "@/lib/dates";
import {
  CategoryDoc,
  ExpenseDoc,
  SettlementDoc,
  SettlementStatus,
  SplitType,
} from "@/server/db/collections";
import {
  objectIdStringSchema,
  paiseAmountSchema,
  PersonalTransactionCategoryRefDto,
} from "./personal";

export const splitTypeSchema = z.enum(["equal", "exact", "percentage", "shares"]);
export const settlementStatusSchema = z.enum(["pending", "completed", "rejected"]);

export const rejectSettlementSchema = z
  .object({
    reason: z
      .string()
      .trim()
      .max(240, "Rejection reason must be at most 240 characters.")
      .optional(),
    note: z
      .string()
      .trim()
      .max(240, "Note must be at most 240 characters.")
      .optional(),
  })
  .strict();

export const expensePayerInputSchema = z
  .object({
    memberId: objectIdStringSchema,
    paidPaise: paiseAmountSchema,
  })
  .strict();

export const expenseSplitInputSchema = z
  .object({
    memberId: objectIdStringSchema,
    exactPaise: z
      .number()
      .int("Exact split amount must be an integer in paise.")
      .min(0, "Exact split amount cannot be negative.")
      .max(MAX_PAISE, `Amount must be at most ${MAX_PAISE} paise.`)
      .optional(),
    percentBp: z
      .number()
      .int("Percentage basis points must be an integer.")
      .min(0, "Percentage cannot be negative.")
      .max(10_000, "Percentage cannot exceed 100%.")
      .optional(),
    shares: z
      .number()
      .int("Shares must be a whole number.")
      .min(1, "Shares must be between 1 and 100.")
      .max(100, "Shares must be between 1 and 100.")
      .optional(),
  })
  .strict();

export const createGroupExpenseSchema = z
  .object({
    title: z
      .string()
      .trim()
      .min(1, "Title must be 1-80 characters.")
      .max(80, "Title must be 1-80 characters."),
    totalPaise: paiseAmountSchema,
    splitType: splitTypeSchema,
    categoryId: objectIdStringSchema,
    expenseDate: z
      .string()
      .trim()
      .refine(isValidCalendarDate, "Invalid YYYY-MM-DD calendar date."),
    note: z
      .string()
      .trim()
      .max(240, "Note must be at most 240 characters.")
      .optional()
      .default(""),
    payers: z
      .array(expensePayerInputSchema)
      .min(1, "Select at least one payer.")
      .max(50, "Too many payers."),
    splits: z
      .array(expenseSplitInputSchema)
      .min(1, "Select at least one participant.")
      .max(50, "Too many split participants."),
  })
  .strict();

export const updateGroupExpenseSchema = z
  .object({
    expectedVersion: z
      .number()
      .int("expectedVersion must be an integer.")
      .min(1, "expectedVersion must be at least 1."),
    title: z
      .string()
      .trim()
      .min(1, "Title must be 1-80 characters.")
      .max(80, "Title must be 1-80 characters.")
      .optional(),
    totalPaise: paiseAmountSchema.optional(),
    splitType: splitTypeSchema.optional(),
    categoryId: objectIdStringSchema.optional(),
    expenseDate: z
      .string()
      .trim()
      .refine(isValidCalendarDate, "Invalid YYYY-MM-DD calendar date.")
      .optional(),
    note: z
      .string()
      .trim()
      .max(240, "Note must be at most 240 characters.")
      .optional(),
    payers: z
      .array(expensePayerInputSchema)
      .min(1, "Select at least one payer.")
      .max(50, "Too many payers.")
      .optional(),
    splits: z
      .array(expenseSplitInputSchema)
      .min(1, "Select at least one participant.")
      .max(50, "Too many split participants.")
      .optional(),
  })
  .strict()
  .refine(
    (d) =>
      d.title !== undefined ||
      d.totalPaise !== undefined ||
      d.splitType !== undefined ||
      d.categoryId !== undefined ||
      d.expenseDate !== undefined ||
      d.note !== undefined ||
      d.payers !== undefined ||
      d.splits !== undefined,
    { message: "Provide at least one expense field to update." },
  );

export const listGroupExpensesQuerySchema = z
  .object({
    categoryId: objectIdStringSchema.optional(),
    memberId: objectIdStringSchema.optional(),
    splitType: splitTypeSchema.optional(),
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

export const createSettlementSchema = z
  .object({
    fromMemberId: objectIdStringSchema,
    toMemberId: objectIdStringSchema,
    amountPaise: paiseAmountSchema,
    settledOn: z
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
  .strict()
  .refine((d) => d.fromMemberId !== d.toMemberId, {
    message: "Sender and receiver must be different members.",
    path: ["toMemberId"],
  });

export const listSettlementsQuerySchema = z
  .object({
    memberId: objectIdStringSchema.optional(),
    status: settlementStatusSchema.optional(),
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
    cursor: z.string().trim().min(1).max(200).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional().default(30),
  })
  .strict()
  .refine((d) => !(d.startDate && d.endDate && d.startDate > d.endDate), {
    message: "'startDate' cannot be after 'endDate'.",
  });

export type CreateGroupExpenseInput = z.infer<typeof createGroupExpenseSchema>;
export type CreateGroupExpensePayload = z.input<typeof createGroupExpenseSchema>;
export type UpdateGroupExpenseInput = z.infer<typeof updateGroupExpenseSchema>;
export type ListGroupExpensesQuery = z.infer<typeof listGroupExpensesQuerySchema>;
export type ListGroupExpensesParams = z.input<
  typeof listGroupExpensesQuerySchema
>;
export type CreateSettlementInput = z.infer<typeof createSettlementSchema>;
export type CreateSettlementPayload = z.input<typeof createSettlementSchema>;
export type ListSettlementsQuery = z.infer<typeof listSettlementsQuerySchema>;
export type ListSettlementsParams = z.input<typeof listSettlementsQuerySchema>;

export interface ExpensePayerDto {
  memberId: string;
  paidPaise: number;
}

export interface ExpenseSplitDto {
  memberId: string;
  owedPaise: number;
  shares?: number;
  percentBp?: number;
}

export interface ExpenseFieldChangeDto {
  field: string;
  label: string;
  fromValue: string;
  toValue: string;
}

export interface ExpenseEditEntryDto {
  version: number;
  editedByMemberId: string;
  editedByName: string;
  editedAt: string;
  changes: ExpenseFieldChangeDto[];
}

export interface GroupExpenseDto {
  id: string;
  groupId: string;
  title: string;
  totalPaise: number;
  splitType: SplitType;
  categoryId: string;
  category: PersonalTransactionCategoryRefDto | null;
  expenseDate: string;
  note: string;
  createdById: string;
  updatedById: string | null;
  version: number;
  payers: ExpensePayerDto[];
  splits: ExpenseSplitDto[];
  editCount: number;
  editHistory: ExpenseEditEntryDto[];
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export interface GroupExpensesPageDto {
  items: GroupExpenseDto[];
  totalSpentPaise: number;
  count: number;
}

export interface GroupSettlementDto {
  id: string;
  groupId: string;
  fromMemberId: string;
  toMemberId: string;
  fromUserId: string | null;
  toUserId: string | null;
  amountPaise: number;
  note: string;
  rejectionReason: string | null;
  settledOn: string;
  status: SettlementStatus;
  requestedByMemberId: string;
  respondedByMemberId: string | null;
  respondedAt: string | null;
  createdById: string;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export interface GroupSettlementsPageDto {
  items: GroupSettlementDto[];
  totalSettledPaise: number;
  count: number;
}

export interface GroupBalancesWithPlanDto {
  groupId: string;
  groupTotalPaise: number;
  outstandingPaise: number;
  members: ComputedMemberBalance[];
  settlementPlan: SettlementPlanStep[];
}

export function toGroupExpenseDto(
  doc: ExpenseDoc,
  category?: CategoryDoc | null,
): GroupExpenseDto {
  return {
    id: doc._id.toHexString(),
    groupId: doc.groupId.toHexString(),
    title: doc.title,
    totalPaise: doc.totalPaise,
    splitType: doc.splitType,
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
    expenseDate: doc.expenseDate,
    note: doc.note,
    createdById: doc.createdById.toHexString(),
    updatedById: doc.updatedById ? doc.updatedById.toHexString() : null,
    version: doc.version,
    payers: doc.payers.map((p) => ({
      memberId: p.memberId.toHexString(),
      paidPaise: p.paidPaise,
    })),
    splits: doc.splits.map((s) => ({
      memberId: s.memberId.toHexString(),
      owedPaise: s.owedPaise,
      ...(s.shares !== undefined ? { shares: s.shares } : {}),
      ...(s.percentBp !== undefined ? { percentBp: s.percentBp } : {}),
    })),
    editCount: doc.editHistory?.length ?? Math.max(0, doc.version - 1),
    editHistory: (doc.editHistory ?? []).map((entry) => ({
      version: entry.version,
      editedByMemberId: entry.editedByMemberId.toHexString(),
      editedByName: entry.editedByName,
      editedAt: entry.editedAt.toISOString(),
      changes: entry.changes.map((c) => ({
        field: c.field,
        label: c.label,
        fromValue: c.fromValue,
        toValue: c.toValue,
      })),
    })),
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
    deletedAt: doc.deletedAt ? doc.deletedAt.toISOString() : null,
  };
}

export function toGroupSettlementDto(doc: SettlementDoc): GroupSettlementDto {
  const updatedAt = doc.updatedAt ?? doc.respondedAt ?? doc.createdAt;
  return {
    id: doc._id.toHexString(),
    groupId: doc.groupId.toHexString(),
    fromMemberId: doc.fromMemberId.toHexString(),
    toMemberId: doc.toMemberId.toHexString(),
    fromUserId: doc.fromUserId ? doc.fromUserId.toHexString() : null,
    toUserId: doc.toUserId ? doc.toUserId.toHexString() : null,
    amountPaise: doc.amountPaise,
    note: doc.note,
    rejectionReason: doc.rejectionReason ?? null,
    settledOn: doc.settledOn,
    status: doc.status ?? "completed",
    requestedByMemberId: (doc.requestedByMemberId ?? doc.createdById).toHexString(),
    respondedByMemberId: doc.respondedByMemberId
      ? doc.respondedByMemberId.toHexString()
      : null,
    respondedAt: doc.respondedAt ? doc.respondedAt.toISOString() : null,
    createdById: doc.createdById.toHexString(),
    createdAt: doc.createdAt.toISOString(),
    updatedAt: updatedAt.toISOString(),
    deletedAt: doc.deletedAt ? doc.deletedAt.toISOString() : null,
  };
}
