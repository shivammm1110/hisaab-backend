import { ObjectId } from "mongodb";
import { assertValidPaise } from "@/domain/money";
import {
  assertValidCalendarDate,
  getYearMonthBounds,
  todayCalendarDate,
} from "@/lib/dates";
import { AppError } from "@/server/api/errors";
import { AuthenticatedActor } from "@/server/auth/require-user";
import { withFinancialTransaction } from "@/server/db/client";
import { parseObjectId } from "@/server/db/collections";
import { categoryRepository } from "@/server/repositories/category.repository";
import { idempotencyRepository } from "@/server/repositories/idempotency.repository";
import {
  decodePersonalTxCursor,
  personalTransactionRepository,
} from "@/server/repositories/personal-transaction.repository";
import {
  CreatePersonalTransactionInput,
  ListPersonalTransactionsQuery,
  PersonalCategoryBreakdownItemDto,
  PersonalSummaryQuery,
  PersonalTransactionDto,
  PersonalTransactionsPageDto,
  PersonalTransactionsSummaryReportDto,
  toPersonalTransactionDto,
  UpdatePersonalTransactionInput,
} from "@/validation/personal";

function resolveDateRange(options: {
  month?: string;
  startDate?: string;
  endDate?: string;
}): { startDate?: string; endDate?: string } {
  if (options.month) {
    return getYearMonthBounds(options.month);
  }
  return {
    startDate: options.startDate,
    endDate: options.endDate,
  };
}

export const personalTransactionService = {
  async listTransactions(
    actor: AuthenticatedActor,
    query: ListPersonalTransactionsQuery,
  ): Promise<{ page: PersonalTransactionsPageDto; nextCursor: string | null }> {
    const categoryId = query.categoryId
      ? parseObjectId(query.categoryId, "categoryId")
      : undefined;
    const { startDate, endDate } = resolveDateRange({
      month: query.month,
      startDate: query.startDate,
      endDate: query.endDate,
    });
    const cursor = query.cursor
      ? decodePersonalTxCursor(query.cursor)
      : undefined;

    const matchingCategoryIds = query.q
      ? await categoryRepository.findVisibleIdsMatchingName(
          actor.userId,
          query.q,
        )
      : undefined;

    const filterOptions = {
      userId: actor.userId,
      kind: query.kind,
      categoryId,
      startDate,
      endDate,
      searchText: query.q,
      matchingCategoryIds,
    };

    const [{ docs, nextCursor }, summary] = await Promise.all([
      personalTransactionRepository.listPaginated({
        ...filterOptions,
        cursor,
        limit: query.limit,
      }),
      personalTransactionRepository.aggregateSummary(filterOptions),
    ]);

    const uniqueCategoryIds: ObjectId[] = [];
    const seen = new Set<string>();
    for (const doc of docs) {
      const hex = doc.categoryId.toHexString();
      if (!seen.has(hex)) {
        seen.add(hex);
        uniqueCategoryIds.push(doc.categoryId);
      }
    }

    const categoryMap = await categoryRepository.findManyVisibleByIds(
      uniqueCategoryIds,
      actor.userId,
    );

    const items = docs.map((doc) =>
      toPersonalTransactionDto(
        doc,
        categoryMap.get(doc.categoryId.toHexString()) ?? null,
      ),
    );

    return {
      page: { items, summary },
      nextCursor,
    };
  },

  async getSummaryReport(
    actor: AuthenticatedActor,
    query: PersonalSummaryQuery,
  ): Promise<PersonalTransactionsSummaryReportDto> {
    let month: string | null = query.month ?? null;
    let startDate: string | null = query.startDate ?? null;
    let endDate: string | null = query.endDate ?? null;

    if (month) {
      const bounds = getYearMonthBounds(month);
      startDate = bounds.startDate;
      endDate = bounds.endDate;
    } else if (!startDate && !endDate) {
      month = todayCalendarDate(actor.user.timezone || "Asia/Kolkata").slice(
        0,
        7,
      );
      const bounds = getYearMonthBounds(month);
      startDate = bounds.startDate;
      endDate = bounds.endDate;
    }

    const breakdown =
      await personalTransactionRepository.aggregateBreakdownByCategory({
        userId: actor.userId,
        kind: query.kind,
        startDate: startDate ?? undefined,
        endDate: endDate ?? undefined,
      });

    const categoryMap = await categoryRepository.findManyVisibleByIds(
      breakdown.rows.map((r) => r.categoryId),
      actor.userId,
    );

    const byCategory: PersonalCategoryBreakdownItemDto[] = breakdown.rows.map(
      (row) => {
        const cat = categoryMap.get(row.categoryId.toHexString());
        return {
          categoryId: row.categoryId.toHexString(),
          kind: row.kind,
          name: cat?.name ?? "Unknown",
          icon: cat?.icon ?? "circle-dot",
          color: cat?.color ?? "#64748B",
          totalPaise: row.totalPaise,
          count: row.count,
        };
      },
    );

    return {
      period: { month, startDate, endDate },
      count: breakdown.count,
      incomePaise: breakdown.incomePaise,
      expensePaise: breakdown.expensePaise,
      netPaise: breakdown.netPaise,
      byCategory,
    };
  },

  async getTransaction(
    actor: AuthenticatedActor,
    rawTransactionId: string,
  ): Promise<PersonalTransactionDto> {
    const txId = parseObjectId(rawTransactionId, "transactionId");
    const doc = await personalTransactionRepository.findActiveById(
      txId,
      actor.userId,
    );
    if (!doc) {
      throw AppError.notFound("Personal transaction not found.");
    }

    const category = await categoryRepository.findVisibleById(
      doc.categoryId,
      actor.userId,
    );
    return toPersonalTransactionDto(doc, category);
  },

  async createTransaction(
    actor: AuthenticatedActor,
    input: CreatePersonalTransactionInput,
    idempotencyKey: string,
  ): Promise<{ transaction: PersonalTransactionDto; replayed: boolean }> {
    assertValidPaise(input.amountPaise, "amountPaise");
    assertValidCalendarDate(input.txnDate, "txnDate");
    const categoryId = parseObjectId(input.categoryId, "categoryId");
    const normalizedNote = input.note ?? "";

    const result = await withFinancialTransaction(async (session) => {
      return idempotencyRepository.executeOnce<PersonalTransactionDto>({
        scope: `personal_tx:${actor.userId.toHexString()}`,
        key: idempotencyKey,
        requestPayload: {
          kind: input.kind,
          amountPaise: input.amountPaise,
          categoryId: input.categoryId,
          txnDate: input.txnDate,
          note: normalizedNote,
        },
        session,
        run: async () => {
          const category = await categoryRepository.findVisibleById(
            categoryId,
            actor.userId,
            session,
          );
          if (!category) {
            throw AppError.notFound("Category not found.");
          }
          if (category.archivedAt != null) {
            throw AppError.validation(
              "Selected category is archived. Choose an active category or unarchive it first.",
              { field: "categoryId" },
            );
          }
          if (category.kind !== input.kind) {
            throw AppError.validation(
              `Selected category belongs to "${category.kind}" entries, not "${input.kind}".`,
              { field: "categoryId" },
            );
          }

          const now = new Date();
          const created = await personalTransactionRepository.create(
            {
              userId: actor.userId,
              kind: input.kind,
              amountPaise: input.amountPaise,
              categoryId: category._id,
              txnDate: input.txnDate,
              note: normalizedNote,
              idempotencyKey,
              createdAt: now,
              updatedAt: now,
              deletedAt: null,
            },
            session,
          );

          return {
            resourceId: created._id,
            response: toPersonalTransactionDto(created, category),
          };
        },
      });
    });

    return {
      transaction: result.response,
      replayed: result.replayed,
    };
  },

  async updateTransaction(
    actor: AuthenticatedActor,
    rawTransactionId: string,
    input: UpdatePersonalTransactionInput,
  ): Promise<PersonalTransactionDto> {
    const txId = parseObjectId(rawTransactionId, "transactionId");
    if (input.amountPaise !== undefined) {
      assertValidPaise(input.amountPaise, "amountPaise");
    }
    if (input.txnDate !== undefined) {
      assertValidCalendarDate(input.txnDate, "txnDate");
    }

    return withFinancialTransaction(async (session) => {
      const existing = await personalTransactionRepository.findActiveById(
        txId,
        actor.userId,
        session,
      );
      if (!existing) {
        throw AppError.notFound("Personal transaction not found.");
      }

      const nextKind = input.kind ?? existing.kind;
      const nextCategoryId =
        input.categoryId !== undefined
          ? parseObjectId(input.categoryId, "categoryId")
          : existing.categoryId;

      const category = await categoryRepository.findVisibleById(
        nextCategoryId,
        actor.userId,
        session,
      );
      if (!category) {
        throw AppError.notFound("Category not found.");
      }

      const categoryChanged =
        input.categoryId !== undefined &&
        !nextCategoryId.equals(existing.categoryId);
      if (categoryChanged && category.archivedAt != null) {
        throw AppError.validation(
          "Selected category is archived. Choose an active category or unarchive it first.",
          { field: "categoryId" },
        );
      }

      if (category.kind !== nextKind) {
        throw AppError.validation(
          `Selected category belongs to "${category.kind}" entries, not "${nextKind}".`,
          { field: "categoryId" },
        );
      }

      const updated = await personalTransactionRepository.updateActive(
        existing._id,
        actor.userId,
        {
          ...(input.kind !== undefined ? { kind: input.kind } : {}),
          ...(input.amountPaise !== undefined
            ? { amountPaise: input.amountPaise }
            : {}),
          ...(input.categoryId !== undefined
            ? { categoryId: nextCategoryId }
            : {}),
          ...(input.txnDate !== undefined ? { txnDate: input.txnDate } : {}),
          ...(input.note !== undefined ? { note: input.note } : {}),
        },
        session,
      );

      if (!updated) {
        throw AppError.notFound("Personal transaction not found.");
      }

      return toPersonalTransactionDto(updated, category);
    });
  },

  async deleteTransaction(
    actor: AuthenticatedActor,
    rawTransactionId: string,
  ): Promise<{ deleted: true; id: string }> {
    const txId = parseObjectId(rawTransactionId, "transactionId");
    const deleted = await personalTransactionRepository.softDelete(
      txId,
      actor.userId,
    );
    if (!deleted) {
      throw AppError.notFound("Personal transaction not found.");
    }
    return { deleted: true, id: deleted._id.toHexString() };
  },

  async restoreTransaction(
    actor: AuthenticatedActor,
    rawTransactionId: string,
  ): Promise<PersonalTransactionDto> {
    const txId = parseObjectId(rawTransactionId, "transactionId");
    const existing = await personalTransactionRepository.findByIdAnyState(
      txId,
      actor.userId,
    );
    if (!existing) {
      throw AppError.notFound("Personal transaction not found.");
    }

    const restored = existing.deletedAt
      ? await personalTransactionRepository.restore(txId, actor.userId)
      : existing;

    if (!restored) {
      throw AppError.notFound("Personal transaction not found.");
    }

    const category = await categoryRepository.findVisibleById(
      restored.categoryId,
      actor.userId,
    );
    return toPersonalTransactionDto(restored, category);
  },
};
