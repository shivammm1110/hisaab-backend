import { ClientSession, ObjectId } from "mongodb";
import { formatInr } from "@/domain/money";
import { computeExpenseSplits, validateExpensePayers } from "@/domain/split";
import { assertValidCalendarDate, getYearMonthBounds } from "@/lib/dates";
import { AppError } from "@/server/api/errors";
import { AuthenticatedActor } from "@/server/auth/require-user";
import { withFinancialTransaction } from "@/server/db/client";
import {
  CategoryDoc,
  ExpenseEditEntryDoc,
  ExpenseFieldChangeDoc,
  ExpensePayerEmbedded,
  ExpenseSplitEmbedded,
  GroupMemberDoc,
  parseObjectId,
  SplitType,
} from "@/server/db/collections";
import { decodeDateIdCursor } from "@/server/db/date-cursor";
import { categoryRepository } from "@/server/repositories/category.repository";
import { expenseRepository } from "@/server/repositories/expense.repository";
import { groupActivityRepository } from "@/server/repositories/group-activity.repository";
import { groupMemberRepository } from "@/server/repositories/group-member.repository";
import { groupRepository } from "@/server/repositories/group.repository";
import { idempotencyRepository } from "@/server/repositories/idempotency.repository";
import { groupService } from "@/server/services/group.service";
import {
  CreateGroupExpenseInput,
  GroupExpenseDto,
  GroupExpensesPageDto,
  ListGroupExpensesQuery,
  toGroupExpenseDto,
  UpdateGroupExpenseInput,
} from "@/validation/expense-settlement";

async function resolveAssignableExpenseCategory(
  categoryId: ObjectId,
  actorUserId: ObjectId,
  session: ClientSession,
): Promise<CategoryDoc> {
  const category = await categoryRepository.findVisibleById(
    categoryId,
    actorUserId,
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
  if (category.kind !== "expense") {
    throw AppError.validation(
      `Selected category belongs to "${category.kind}" entries, not "expense".`,
      { field: "categoryId" },
    );
  }
  return category;
}

const SPLIT_TYPE_LABELS: Record<SplitType, string> = {
  equal: "Equal",
  exact: "Exact",
  percentage: "Percentage",
  shares: "Shares",
};

function formatPayersSummary(
  payers: readonly ExpensePayerEmbedded[],
  memberNames: Map<string, string>,
): string {
  return [...payers]
    .sort((a, b) => a.memberId.toHexString().localeCompare(b.memberId.toHexString()))
    .map(
      (p) =>
        `${memberNames.get(p.memberId.toHexString()) ?? "Member"} ${formatInr(p.paidPaise)}`,
    )
    .join(", ");
}

function formatSplitsSummary(
  splits: readonly ExpenseSplitEmbedded[],
  memberNames: Map<string, string>,
): string {
  return [...splits]
    .sort((a, b) => a.memberId.toHexString().localeCompare(b.memberId.toHexString()))
    .map(
      (s) =>
        `${memberNames.get(s.memberId.toHexString()) ?? "Member"} ${formatInr(s.owedPaise)}`,
    )
    .join(", ");
}

function buildExpenseFieldChanges(params: {
  existing: {
    title: string;
    totalPaise: number;
    splitType: SplitType;
    categoryId: ObjectId;
    expenseDate: string;
    note: string;
    payers: readonly ExpensePayerEmbedded[];
    splits: readonly ExpenseSplitEmbedded[];
  };
  next: {
    title: string;
    totalPaise: number;
    splitType: SplitType;
    categoryId: ObjectId;
    expenseDate: string;
    note: string;
    payers: readonly ExpensePayerEmbedded[];
    splits: readonly ExpenseSplitEmbedded[];
  };
  previousCategoryName: string;
  nextCategoryName: string;
  memberNames: Map<string, string>;
}): ExpenseFieldChangeDoc[] {
  const { existing, next, previousCategoryName, nextCategoryName, memberNames } =
    params;
  const changes: ExpenseFieldChangeDoc[] = [];

  if (existing.title !== next.title) {
    changes.push({
      field: "title",
      label: "Title",
      fromValue: existing.title,
      toValue: next.title,
    });
  }
  if (existing.totalPaise !== next.totalPaise) {
    changes.push({
      field: "totalPaise",
      label: "Amount",
      fromValue: formatInr(existing.totalPaise),
      toValue: formatInr(next.totalPaise),
    });
  }
  if (existing.splitType !== next.splitType) {
    changes.push({
      field: "splitType",
      label: "Split mode",
      fromValue: SPLIT_TYPE_LABELS[existing.splitType],
      toValue: SPLIT_TYPE_LABELS[next.splitType],
    });
  }
  if (!existing.categoryId.equals(next.categoryId)) {
    changes.push({
      field: "categoryId",
      label: "Category",
      fromValue: previousCategoryName,
      toValue: nextCategoryName,
    });
  }
  if (existing.expenseDate !== next.expenseDate) {
    changes.push({
      field: "expenseDate",
      label: "Date",
      fromValue: existing.expenseDate,
      toValue: next.expenseDate,
    });
  }
  if (existing.note !== next.note) {
    changes.push({
      field: "note",
      label: "Note",
      fromValue: existing.note.trim().length > 0 ? existing.note : "None",
      toValue: next.note.trim().length > 0 ? next.note : "None",
    });
  }

  const prevPayers = formatPayersSummary(existing.payers, memberNames);
  const nextPayers = formatPayersSummary(next.payers, memberNames);
  if (prevPayers !== nextPayers) {
    changes.push({
      field: "payers",
      label: "Paid by",
      fromValue: prevPayers,
      toValue: nextPayers,
    });
  }

  const prevSplits = formatSplitsSummary(existing.splits, memberNames);
  const nextSplits = formatSplitsSummary(next.splits, memberNames);
  if (prevSplits !== nextSplits) {
    changes.push({
      field: "splits",
      label: "Split breakdown",
      fromValue: prevSplits,
      toValue: nextSplits,
    });
  }

  return changes;
}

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

async function notifyActiveMembersExcludingActor(params: {
  groupId: ObjectId;
  actorUserId: ObjectId;
  members: readonly GroupMemberDoc[];
  type: string;
  title: string;
  body: string;
  entityType: string;
  entityId: ObjectId;
  now: Date;
  session: ClientSession;
}): Promise<void> {
  const notifications = params.members
    .filter(
      (m) =>
        m.status === "active" &&
        m.userId !== null &&
        !m.userId.equals(params.actorUserId),
    )
    .map((m) => ({
      userId: m.userId!,
      type: params.type,
      title: params.title,
      body: params.body,
      groupId: params.groupId,
      entityType: params.entityType,
      entityId: params.entityId,
      readAt: null,
      createdAt: params.now,
    }));

  await groupActivityRepository.enqueueManyNotifications(
    notifications,
    params.session,
  );
}

export const expenseService = {
  async listExpenses(
    actor: AuthenticatedActor,
    rawGroupId: string,
    query: ListGroupExpensesQuery,
  ): Promise<{ page: GroupExpensesPageDto; nextCursor: string | null }> {
    const access = await groupService.requireActiveAccess(
      rawGroupId,
      actor.userId,
    );

    const categoryId = query.categoryId
      ? parseObjectId(query.categoryId, "categoryId")
      : undefined;
    const memberId = query.memberId
      ? parseObjectId(query.memberId, "memberId")
      : undefined;
    const { startDate, endDate } = resolveDateRange({
      month: query.month,
      startDate: query.startDate,
      endDate: query.endDate,
    });
    const cursor = query.cursor ? decodeDateIdCursor(query.cursor) : undefined;
    const matchingCategoryIds = query.q
      ? await categoryRepository.findVisibleIdsMatchingName(
          actor.userId,
          query.q,
        )
      : undefined;

    const filters = {
      groupId: access.group._id,
      categoryId,
      memberId,
      splitType: query.splitType,
      startDate,
      endDate,
      searchText: query.q,
      matchingCategoryIds,
    };

    const [{ docs, nextCursor }, summary] = await Promise.all([
      expenseRepository.listPaginated({
        ...filters,
        cursor,
        limit: query.limit,
      }),
      expenseRepository.aggregateSummary(filters),
    ]);

    const categoryMap = await categoryRepository.findByIds(
      docs.map((d) => d.categoryId),
    );

    return {
      page: {
        items: docs.map((d) =>
          toGroupExpenseDto(d, categoryMap.get(d.categoryId.toHexString()) ?? null),
        ),
        totalSpentPaise: summary.totalSpentPaise,
        count: summary.count,
      },
      nextCursor,
    };
  },

  async getExpenseDetail(
    actor: AuthenticatedActor,
    rawGroupId: string,
    rawExpenseId: string,
  ): Promise<GroupExpenseDto> {
    const access = await groupService.requireActiveAccess(
      rawGroupId,
      actor.userId,
    );
    const expenseId = parseObjectId(rawExpenseId, "expenseId");
    const doc = await expenseRepository.findById(access.group._id, expenseId);
    if (!doc) {
      throw AppError.notFound("Expense not found.");
    }

    const categoryMap = await categoryRepository.findByIds([doc.categoryId]);
    return toGroupExpenseDto(
      doc,
      categoryMap.get(doc.categoryId.toHexString()) ?? null,
    );
  },

  async createExpense(
    actor: AuthenticatedActor,
    rawGroupId: string,
    input: CreateGroupExpenseInput,
    idempotencyKey: string,
  ): Promise<{ expense: GroupExpenseDto; replayed: boolean }> {
    assertValidCalendarDate(input.expenseDate, "expenseDate");
    const categoryId = parseObjectId(input.categoryId, "categoryId");
    const payerInputs = input.payers.map((p) => ({
      memberId: parseObjectId(p.memberId, "payers"),
      paidPaise: p.paidPaise,
    }));
    const splitInputs = input.splits.map((s) => ({
      memberId: parseObjectId(s.memberId, "splits"),
      exactPaise: s.exactPaise,
      percentBp: s.percentBp,
      shares: s.shares,
    }));
    const normalizedNote = input.note ?? "";

    const result = await withFinancialTransaction(async (session) => {
      const access = await groupService.requireActiveAccess(
        rawGroupId,
        actor.userId,
        { requireNotArchived: true },
        session,
      );

      return idempotencyRepository.executeOnce<GroupExpenseDto>({
        scope: `group_expense:${access.group._id.toHexString()}`,
        key: idempotencyKey,
        requestPayload: {
          title: input.title,
          totalPaise: input.totalPaise,
          splitType: input.splitType,
          categoryId: input.categoryId,
          expenseDate: input.expenseDate,
          note: normalizedNote,
          payers: input.payers,
          splits: input.splits,
        },
        session,
        run: async () => {
          const [category, activeMembers] = await Promise.all([
            resolveAssignableExpenseCategory(categoryId, actor.userId, session),
            groupMemberRepository.listByGroup(
              access.group._id,
              { activeOnly: true },
              session,
            ),
          ]);

          const validatedPayers = validateExpensePayers({
            totalPaise: input.totalPaise,
            payers: payerInputs,
            orderedValidMembers: activeMembers,
          });
          const computedSplits = computeExpenseSplits({
            totalPaise: input.totalPaise,
            splitType: input.splitType,
            inputs: splitInputs,
            orderedValidMembers: activeMembers,
          });

          const now = new Date();
          const created = await expenseRepository.create(
            {
              groupId: access.group._id,
              title: input.title,
              totalPaise: input.totalPaise,
              splitType: input.splitType,
              categoryId: category._id,
              expenseDate: input.expenseDate,
              note: normalizedNote,
              createdById: access.member._id,
              updatedById: null,
              version: 1,
              idempotencyKey,
              payers: validatedPayers,
              splits: computedSplits,
              createdAt: now,
              updatedAt: now,
              deletedAt: null,
            },
            session,
          );

          await Promise.all([
            groupRepository.touchUpdatedAt(access.group._id, now, session),
            groupActivityRepository.append(
              {
                groupId: access.group._id,
                actorMemberId: access.member._id,
                action: "expense_added",
                entityType: "expense",
                entityId: created._id,
                summary: `${access.member.displayNameSnapshot} added ${input.title} · ${formatInr(input.totalPaise)}`,
                metadata: {
                  type: "expense",
                  status: "completed",
                  title: input.title,
                  amountPaise: input.totalPaise,
                  groupId: access.group._id.toHexString(),
                  groupName: access.group.name,
                  payerNames: activeMembers
                    .filter((m) =>
                      validatedPayers.some((p) => p.memberId.equals(m._id)),
                    )
                    .map((m) => m.displayNameSnapshot),
                  expenseDate: input.expenseDate,
                },
                createdAt: now,
              },
              session,
            ),
            notifyActiveMembersExcludingActor({
              groupId: access.group._id,
              actorUserId: actor.userId,
              members: activeMembers,
              type: "expense_added",
              title:
                (access.group.kind ?? "group") === "direct"
                  ? `1-to-1 expense from ${access.member.displayNameSnapshot}`
                  : `New expense in ${access.group.name}`,
              body: `${access.member.displayNameSnapshot} added "${input.title}" (${formatInr(input.totalPaise)})`,
              entityType: "expense",
              entityId: created._id,
              now,
              session,
            }),
          ]);

          return {
            resourceId: created._id,
            response: toGroupExpenseDto(created, category),
          };
        },
      });
    });

    return {
      expense: result.response,
      replayed: result.replayed,
    };
  },

  async updateExpense(
    actor: AuthenticatedActor,
    rawGroupId: string,
    rawExpenseId: string,
    input: UpdateGroupExpenseInput,
  ): Promise<GroupExpenseDto> {
    const expenseId = parseObjectId(rawExpenseId, "expenseId");
    if (input.expenseDate !== undefined) {
      assertValidCalendarDate(input.expenseDate, "expenseDate");
    }

    return withFinancialTransaction(async (session) => {
      const access = await groupService.requireActiveAccess(
        rawGroupId,
        actor.userId,
        { requireNotArchived: true },
        session,
      );

      const existing = await expenseRepository.findById(
        access.group._id,
        expenseId,
        {},
        session,
      );
      if (!existing) {
        throw AppError.notFound("Expense not found.");
      }

      const allMembers = await groupMemberRepository.listByGroup(
        access.group._id,
        {},
        session,
      );
      const activeMembers = allMembers.filter((m) => m.status === "active");
      const isOneToOne =
        (access.group.kind ?? "group") === "direct" ||
        activeMembers.length === 2;

      if (
        !isOneToOne &&
        access.member.role === "member" &&
        !existing.createdById.equals(access.member._id)
      ) {
        throw AppError.forbidden("You can only edit expenses you created.");
      }

      if (existing.version !== input.expectedVersion) {
        throw AppError.versionConflict(
          "Someone else edited this expense. Reload the latest version before saving.",
        );
      }

      const nextCategoryId =
        input.categoryId !== undefined
          ? parseObjectId(input.categoryId, "categoryId")
          : existing.categoryId;
      const categoryChanged =
        input.categoryId !== undefined &&
        !nextCategoryId.equals(existing.categoryId);

      const category = categoryChanged
        ? await resolveAssignableExpenseCategory(
            nextCategoryId,
            actor.userId,
            session,
          )
        : ((await categoryRepository.findByIds([nextCategoryId], session)).get(
            nextCategoryId.toHexString(),
          ) ?? null);

      if (!category) {
        throw AppError.notFound("Category not found.");
      }

      const previousCategory = categoryChanged
        ? ((
            await categoryRepository.findByIds([existing.categoryId], session)
          ).get(existing.categoryId.toHexString()) ?? null)
        : category;

      const nextTotalPaise = input.totalPaise ?? existing.totalPaise;
      const nextSplitType = input.splitType ?? existing.splitType;
      const nextTitle = input.title ?? existing.title;
      const nextExpenseDate = input.expenseDate ?? existing.expenseDate;
      const nextNote = input.note ?? existing.note;

      const payerMembersScope = input.payers
        ? activeMembers
        : allMembers.filter(
            (m) =>
              m.status === "active" ||
              existing.payers.some((p) => p.memberId.equals(m._id)),
          );
      const splitMembersScope = input.splits
        ? activeMembers
        : allMembers.filter(
            (m) =>
              m.status === "active" ||
              existing.splits.some((s) => s.memberId.equals(m._id)),
          );

      const payerInputs = input.payers
        ? input.payers.map((p) => ({
            memberId: parseObjectId(p.memberId, "payers"),
            paidPaise: p.paidPaise,
          }))
        : existing.payers.map((p) => ({
            memberId: p.memberId,
            paidPaise: p.paidPaise,
          }));

      const splitInputs = input.splits
        ? input.splits.map((s) => ({
            memberId: parseObjectId(s.memberId, "splits"),
            exactPaise: s.exactPaise,
            percentBp: s.percentBp,
            shares: s.shares,
          }))
        : existing.splits.map((s) => ({
            memberId: s.memberId,
            exactPaise:
              nextSplitType === "exact" ? s.owedPaise : undefined,
            percentBp: s.percentBp,
            shares: s.shares,
          }));

      const validatedPayers = validateExpensePayers({
        totalPaise: nextTotalPaise,
        payers: payerInputs,
        orderedValidMembers: payerMembersScope,
      });
      const computedSplits = computeExpenseSplits({
        totalPaise: nextTotalPaise,
        splitType: nextSplitType,
        inputs: splitInputs,
        orderedValidMembers: splitMembersScope,
      });

      const now = new Date();
      const memberNames = new Map(
        allMembers.map((m) => [m._id.toHexString(), m.displayNameSnapshot]),
      );
      const changes = buildExpenseFieldChanges({
        existing,
        next: {
          title: nextTitle,
          totalPaise: nextTotalPaise,
          splitType: nextSplitType,
          categoryId: category._id,
          expenseDate: nextExpenseDate,
          note: nextNote,
          payers: validatedPayers,
          splits: computedSplits,
        },
        previousCategoryName: previousCategory?.name ?? "Category",
        nextCategoryName: category.name,
        memberNames,
      });
      const editEntry: ExpenseEditEntryDoc | null =
        changes.length > 0
          ? {
              version: input.expectedVersion + 1,
              editedByMemberId: access.member._id,
              editedByName: access.member.displayNameSnapshot,
              editedAt: now,
              changes,
            }
          : null;

      const updated = await expenseRepository.updateWithVersionCheck(
        access.group._id,
        existing._id,
        input.expectedVersion,
        {
          title: nextTitle,
          totalPaise: nextTotalPaise,
          splitType: nextSplitType,
          categoryId: category._id,
          expenseDate: nextExpenseDate,
          note: nextNote,
          updatedById: access.member._id,
          payers: validatedPayers,
          splits: computedSplits,
          updatedAt: now,
        },
        editEntry,
        session,
      );

      if (!updated) {
        throw AppError.versionConflict(
          "Someone else edited this expense. Reload the latest version before saving.",
        );
      }

      const nextEditCount =
        updated.editHistory?.length ?? existing.editHistory?.length ?? 0;
      const changesText = changes
        .slice(0, 3)
        .map((c) => `${c.label}: ${c.fromValue} → ${c.toValue}`)
        .join(", ");

      await Promise.all([
        groupRepository.touchUpdatedAt(access.group._id, now, session),
        groupActivityRepository.append(
          {
            groupId: access.group._id,
            actorMemberId: access.member._id,
            action: "expense_updated",
            entityType: "expense",
            entityId: updated._id,
            summary:
              changesText.length > 0
                ? `${access.member.displayNameSnapshot} updated ${nextTitle} · ${changesText}`
                : `${access.member.displayNameSnapshot} updated ${nextTitle} · ${formatInr(nextTotalPaise)}`,
            metadata: {
              type: "expense",
              status: "updated",
              editCount: nextEditCount,
              editedByName: access.member.displayNameSnapshot,
              changes,
            },
            createdAt: now,
          },
          session,
        ),
        notifyActiveMembersExcludingActor({
          groupId: access.group._id,
          actorUserId: actor.userId,
          members: activeMembers,
          type: "expense_updated",
          title: isOneToOne
            ? `1-to-1 expense updated by ${access.member.displayNameSnapshot}`
            : `Expense updated in ${access.group.name}`,
          body:
            changesText.length > 0
              ? `${access.member.displayNameSnapshot} edited "${nextTitle}" (${nextEditCount}×): ${changesText}`
              : `${access.member.displayNameSnapshot} updated "${nextTitle}" (${formatInr(nextTotalPaise)})`,
          entityType: "expense",
          entityId: updated._id,
          now,
          session,
        }),
      ]);

      return toGroupExpenseDto(updated, category);
    });
  },

  async deleteExpense(
    actor: AuthenticatedActor,
    rawGroupId: string,
    rawExpenseId: string,
  ): Promise<{ deleted: true; id: string }> {
    const expenseId = parseObjectId(rawExpenseId, "expenseId");

    return withFinancialTransaction(async (session) => {
      const access = await groupService.requireActiveAccess(
        rawGroupId,
        actor.userId,
        { requireNotArchived: true },
        session,
      );

      const existing = await expenseRepository.findById(
        access.group._id,
        expenseId,
        {},
        session,
      );
      if (!existing) {
        throw AppError.notFound("Expense not found.");
      }

      if (
        access.member.role === "member" &&
        !existing.createdById.equals(access.member._id)
      ) {
        throw AppError.forbidden("You can only delete expenses you created.");
      }

      const now = new Date();
      const [deleted, activeMembers] = await Promise.all([
        expenseRepository.softDelete(
          access.group._id,
          existing._id,
          access.member._id,
          now,
          session,
        ),
        groupMemberRepository.listByGroup(
          access.group._id,
          { activeOnly: true },
          session,
        ),
      ]);

      if (!deleted) {
        throw AppError.notFound("Expense not found.");
      }

      await Promise.all([
        groupRepository.touchUpdatedAt(access.group._id, now, session),
        groupActivityRepository.append(
          {
            groupId: access.group._id,
            actorMemberId: access.member._id,
            action: "expense_deleted",
            entityType: "expense",
            entityId: existing._id,
            summary: `${access.member.displayNameSnapshot} deleted ${existing.title} · ${formatInr(existing.totalPaise)}`,
            metadata: {
              type: "expense",
              status: "deleted",
              title: existing.title,
              amountPaise: existing.totalPaise,
              groupId: access.group._id.toHexString(),
              groupName: access.group.name,
            },
            createdAt: now,
          },
          session,
        ),
        notifyActiveMembersExcludingActor({
          groupId: access.group._id,
          actorUserId: actor.userId,
          members: activeMembers,
          type: "expense_deleted",
          title:
            (access.group.kind ?? "group") === "direct"
              ? `1-to-1 expense removed by ${access.member.displayNameSnapshot}`
              : `Expense removed in ${access.group.name}`,
          body: `${access.member.displayNameSnapshot} deleted "${existing.title}" (${formatInr(existing.totalPaise)})`,
          entityType: "balances",
          entityId: existing._id,
          now,
          session,
        }),
      ]);

      return { deleted: true, id: existing._id.toHexString() };
    });
  },

  async restoreExpense(
    actor: AuthenticatedActor,
    rawGroupId: string,
    rawExpenseId: string,
  ): Promise<GroupExpenseDto> {
    const expenseId = parseObjectId(rawExpenseId, "expenseId");

    return withFinancialTransaction(async (session) => {
      const access = await groupService.requireActiveAccess(
        rawGroupId,
        actor.userId,
        { requireNotArchived: true },
        session,
      );

      const existing = await expenseRepository.findById(
        access.group._id,
        expenseId,
        { includeDeleted: true },
        session,
      );
      if (!existing) {
        throw AppError.notFound("Expense not found.");
      }

      if (
        access.member.role === "member" &&
        !existing.createdById.equals(access.member._id)
      ) {
        throw AppError.forbidden("You can only restore expenses you created.");
      }

      if (existing.deletedAt == null) {
        const categoryMap = await categoryRepository.findByIds(
          [existing.categoryId],
          session,
        );
        return toGroupExpenseDto(
          existing,
          categoryMap.get(existing.categoryId.toHexString()) ?? null,
        );
      }

      const now = new Date();
      const [restored, categoryMap] = await Promise.all([
        expenseRepository.restore(
          access.group._id,
          existing._id,
          access.member._id,
          now,
          session,
        ),
        categoryRepository.findByIds([existing.categoryId], session),
      ]);

      if (!restored) {
        throw AppError.notFound("Expense not found.");
      }

      await Promise.all([
        groupRepository.touchUpdatedAt(access.group._id, now, session),
        groupActivityRepository.append(
          {
            groupId: access.group._id,
            actorMemberId: access.member._id,
            action: "expense_added",
            entityType: "expense",
            entityId: restored._id,
            summary: `${access.member.displayNameSnapshot} restored ${restored.title}`,
            createdAt: now,
          },
          session,
        ),
      ]);

      return toGroupExpenseDto(
        restored,
        categoryMap.get(restored.categoryId.toHexString()) ?? null,
      );
    });
  },
};
