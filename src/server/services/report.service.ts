import { computeGroupBalances, isSettlementCompleted } from "@/domain/balance";
import {
  buildGroupCsv,
  buildPersonalCsv,
  sanitizeDownloadSlug,
} from "@/domain/csv";
import {
  buildCategorySlicesFromTotals,
  computeDashboardGroupContribution,
  computeGroupReportMetrics,
  computePersonalReportMetrics,
  MonthlySummaryPointDto,
} from "@/domain/report";
import {
  getYearMonthBounds,
  lastNYearMonths,
  todayCalendarDate,
} from "@/lib/dates";
import { AuthenticatedActor } from "@/server/auth/require-user";
import { CategoryDoc, parseObjectId } from "@/server/db/collections";
import { categoryRepository } from "@/server/repositories/category.repository";
import { expenseRepository } from "@/server/repositories/expense.repository";
import { groupActivityRepository } from "@/server/repositories/group-activity.repository";
import { groupRepository } from "@/server/repositories/group.repository";
import { personalTransactionRepository } from "@/server/repositories/personal-transaction.repository";
import { userContactRepository } from "@/server/repositories/user-contact.repository";
import { settlementRepository } from "@/server/repositories/settlement.repository";
import { groupService } from "@/server/services/group.service";
import { toGroupActivityDto, toGroupBalancesDto } from "@/validation/group";
import {
  toCategoryDto,
  toPersonalTransactionDto,
} from "@/validation/personal";
import {
  DashboardQuery,
  DashboardReportDto,
  GroupReportDto,
  PersonalReportDto,
  ReportPeriodQuery,
} from "@/validation/report";

function toCategoryMap(docs: readonly CategoryDoc[]): Map<string, CategoryDoc> {
  const map = new Map<string, CategoryDoc>();
  for (const doc of docs) {
    map.set(doc._id.toHexString(), doc);
  }
  return map;
}

function buildTrendSeries(
  months: readonly string[],
  totalsByMonth: ReadonlyMap<
    string,
    { incomePaise: number; expensePaise: number }
  >,
): MonthlySummaryPointDto[] {
  return months.map((month) => {
    const entry = totalsByMonth.get(month) ?? {
      incomePaise: 0,
      expensePaise: 0,
    };
    return {
      month,
      incomePaise: entry.incomePaise,
      expensePaise: entry.expensePaise,
      netPaise: entry.incomePaise - entry.expensePaise,
    };
  });
}

function resolveRequiredReportBounds(
  actorTimeZone: string,
  query: ReportPeriodQuery,
): { month: string | null; startDate: string; endDate: string } {
  const today = todayCalendarDate(actorTimeZone || "Asia/Kolkata");
  if (query.month) {
    const bounds = getYearMonthBounds(query.month);
    return { month: query.month, ...bounds };
  }
  if (!query.startDate && !query.endDate) {
    const currentMonth = today.slice(0, 7);
    const bounds = getYearMonthBounds(currentMonth);
    return { month: currentMonth, ...bounds };
  }
  const endDate = query.endDate ?? today;
  const startDate =
    query.startDate ?? getYearMonthBounds(endDate.slice(0, 7)).startDate;
  return { month: null, startDate, endDate };
}

function resolveOptionalReportBounds(query: ReportPeriodQuery): {
  month: string | null;
  startDate: string | null;
  endDate: string | null;
} {
  if (query.month) {
    const bounds = getYearMonthBounds(query.month);
    return {
      month: query.month,
      startDate: bounds.startDate,
      endDate: bounds.endDate,
    };
  }
  return {
    month: null,
    startDate: query.startDate ?? null,
    endDate: query.endDate ?? null,
  };
}

export const reportService = {
  async getDashboard(
    actor: AuthenticatedActor,
    query: DashboardQuery,
  ): Promise<DashboardReportDto> {
    const month =
      query.month ??
      todayCalendarDate(actor.user.timezone || "Asia/Kolkata").slice(0, 7);
    const monthBounds = getYearMonthBounds(month);
    const trendMonths = lastNYearMonths(month, 6);
    const trendStart = getYearMonthBounds(trendMonths[0]!).startDate;

    const [
      monthTransactions,
      recentTxDocs,
      monthlyTotalsMap,
      allGroups,
      totalPersonalCount,
      visibleCategories,
    ] = await Promise.all([
      personalTransactionRepository.listAllActive({
        userId: actor.userId,
        startDate: monthBounds.startDate,
        endDate: monthBounds.endDate,
      }),
      personalTransactionRepository.listAllActive({
        userId: actor.userId,
        limit: 5,
      }),
      personalTransactionRepository.aggregateMonthlyTotals({
        userId: actor.userId,
        startDate: trendStart,
        endDate: monthBounds.endDate,
      }),
      groupService.listGroups(actor, {}),
      personalTransactionRepository.countActiveForUser(actor.userId),
      categoryRepository.listVisibleForUser(actor.userId, {
        includeArchived: true,
      }),
    ]);

    const categoriesById = toCategoryMap(visibleCategories);
    const monthMetrics = computePersonalReportMetrics({
      transactions: monthTransactions,
      categoriesById,
    });

    const userMemberIdHexSet = new Set(allGroups.map((g) => g.callerMember.id));
    const userMemberObjectIds = allGroups.map((g) =>
      parseObjectId(g.callerMember.id, "memberId"),
    );
    const groupObjectIds = allGroups.map((g) =>
      parseObjectId(g.group.id, "groupId"),
    );
    const groupNameById = new Map(
      allGroups.map((g) => {
        if (g.group.kind === "direct") {
          const peer = g.members.find((m) => m.id !== g.callerMember.id);
          return [g.group.id, peer?.displayName ?? g.group.name];
        }
        return [g.group.id, g.group.name];
      }),
    );

    const [
      groupExpensesForTrend,
      completedIncomingSettlementsForTrend,
      recentGroupActivityDocs,
    ] = await Promise.all([
      expenseRepository.listActivePaidByMemberIds({
        memberIds: userMemberObjectIds,
        startDate: trendStart,
        endDate: monthBounds.endDate,
      }),
      settlementRepository.listCompletedIncomingForMemberIds({
        memberIds: userMemberObjectIds,
        startDate: trendStart,
        endDate: monthBounds.endDate,
      }),
      groupActivityRepository.listRecentForGroups(groupObjectIds, 15),
    ]);

    const groupContrib = computeDashboardGroupContribution({
      month,
      userMemberIds: userMemberIdHexSet,
      groupExpenses: groupExpensesForTrend,
      settlements: completedIncomingSettlementsForTrend,
    });

    const mergedMonthlyTotals = new Map<
      string,
      { incomePaise: number; expensePaise: number }
    >();
    for (const [ym, entry] of monthlyTotalsMap.entries()) {
      mergedMonthlyTotals.set(ym, { ...entry });
    }
    for (const [ym, gEntry] of groupContrib.monthlyTotals.entries()) {
      const existing = mergedMonthlyTotals.get(ym) ?? {
        incomePaise: 0,
        expensePaise: 0,
      };
      existing.incomePaise += gEntry.incomePaise;
      existing.expensePaise += gEntry.expensePaise;
      mergedMonthlyTotals.set(ym, existing);
    }

    const totalIncomePaise =
      monthMetrics.totalIncomePaise + groupContrib.monthGroupIncomePaise;
    const totalExpensePaise =
      monthMetrics.totalExpensePaise + groupContrib.monthGroupExpensePaise;

    const mergedCatTotals = new Map<string, number>();
    for (const slice of monthMetrics.categorySlices) {
      mergedCatTotals.set(slice.categoryId, slice.amountPaise);
    }
    for (const [catId, amountPaise] of groupContrib.monthCategoryExpenseTotals.entries()) {
      mergedCatTotals.set(
        catId,
        (mergedCatTotals.get(catId) ?? 0) + amountPaise,
      );
    }

    const categorySlices = buildCategorySlicesFromTotals({
      totalsByCategory: mergedCatTotals,
      categoriesById,
      totalExpensePaise,
    });
    const sixMonthTrend = buildTrendSeries(trendMonths, mergedMonthlyTotals);

    const activeGroups = allGroups.filter((g) => g.group.status === "active");
    let youAreOwedGroupsPaise = 0;
    let youOweGroupsPaise = 0;
    for (const g of activeGroups) {
      if (g.callerNetPaise > 0) {
        youAreOwedGroupsPaise += g.callerNetPaise;
      } else if (g.callerNetPaise < 0) {
        youOweGroupsPaise += -g.callerNetPaise;
      }
    }

    return {
      month,
      monthSummary: {
        month,
        incomePaise: totalIncomePaise,
        expensePaise: totalExpensePaise,
        netPaise: totalIncomePaise - totalExpensePaise,
      },
      youAreOwedGroupsPaise,
      youOweGroupsPaise,
      categorySlices,
      sixMonthTrend,
      recentTransactions: recentTxDocs.map((tx) =>
        toPersonalTransactionDto(
          tx,
          categoriesById.get(tx.categoryId.toHexString()) ?? null,
        ),
      ),
      recentGroupActivities: recentGroupActivityDocs.map((doc) => {
        const dto = toGroupActivityDto(doc);
        const groupName = groupNameById.get(dto.groupId);
        if (groupName) {
          dto.metadata = { ...(dto.metadata ?? {}), groupName };
        }
        return dto;
      }),
      topGroups: activeGroups.slice(0, 3),
      isCompletelyEmpty: totalPersonalCount === 0 && allGroups.length === 0,
    };
  },

  async getPersonalReport(
    actor: AuthenticatedActor,
    query: ReportPeriodQuery,
  ): Promise<PersonalReportDto> {
    const period = resolveRequiredReportBounds(
      actor.user.timezone || "Asia/Kolkata",
      query,
    );
    const trendMonths = lastNYearMonths(period.endDate.slice(0, 7), 6);
    const trendStart = getYearMonthBounds(trendMonths[0]!).startDate;
    const trendEnd = getYearMonthBounds(
      trendMonths[trendMonths.length - 1]!,
    ).endDate;

    const [transactions, monthlyTotalsMap, visibleCategories] =
      await Promise.all([
        personalTransactionRepository.listAllActive({
          userId: actor.userId,
          startDate: period.startDate,
          endDate: period.endDate,
        }),
        personalTransactionRepository.aggregateMonthlyTotals({
          userId: actor.userId,
          startDate: trendStart,
          endDate: trendEnd,
        }),
        categoryRepository.listVisibleForUser(actor.userId, {
          includeArchived: true,
        }),
      ]);

    const categoriesById = toCategoryMap(visibleCategories);
    const metrics = computePersonalReportMetrics({
      transactions,
      categoriesById,
    });

    return {
      period,
      count: metrics.count,
      totalIncomePaise: metrics.totalIncomePaise,
      totalExpensePaise: metrics.totalExpensePaise,
      netPaise: metrics.netPaise,
      categorySlices: metrics.categorySlices,
      monthlyTrend: buildTrendSeries(trendMonths, monthlyTotalsMap),
      dailySeries: metrics.dailySeries,
    };
  },

  async getGroupReport(
    actor: AuthenticatedActor,
    rawGroupId: string,
    query: ReportPeriodQuery,
  ): Promise<GroupReportDto> {
    const access = await groupService.requireActiveAccess(
      rawGroupId,
      actor.userId,
      { allowDeleted: true },
    );
    const period = resolveOptionalReportBounds(query);
    const bundle = await groupRepository.findGroupLedgerBundle(
      access.group._id,
    );

    const filteredExpenses = bundle.expenses.filter((e) => {
      if (e.deletedAt) return false;
      if (period.startDate && e.expenseDate < period.startDate) return false;
      if (period.endDate && e.expenseDate > period.endDate) return false;
      return true;
    });

    const categoriesById = await categoryRepository.findByIds(
      filteredExpenses.map((e) => e.categoryId),
    );
    const metrics = computeGroupReportMetrics({
      expenses: filteredExpenses,
      categoriesById,
    });
    const balances = computeGroupBalances({
      members: bundle.members,
      expenses: bundle.expenses,
      settlements: bundle.settlements,
    });

    return {
      groupId: access.group._id.toHexString(),
      period,
      expenseCount: metrics.expenseCount,
      totalSpentPaise: metrics.totalSpentPaise,
      categorySlices: metrics.categorySlices,
      dailySeries: metrics.dailySeries,
      balances: toGroupBalancesDto(balances),
    };
  },

  async exportPersonalCsv(
    actor: AuthenticatedActor,
    query: ReportPeriodQuery,
  ): Promise<{ filename: string; csv: string }> {
    const period = resolveOptionalReportBounds(query);
    const transactions = await personalTransactionRepository.listAllActive({
      userId: actor.userId,
      startDate: period.startDate ?? undefined,
      endDate: period.endDate ?? undefined,
    });
    const categoriesById = await categoryRepository.findByIds(
      transactions.map((t) => t.categoryId),
    );
    const csv = buildPersonalCsv({ transactions, categoriesById });
    return {
      filename: "hisaab-personal-export.csv",
      csv,
    };
  },

  async exportGroupCsv(
    actor: AuthenticatedActor,
    rawGroupId: string,
  ): Promise<{ filename: string; csv: string }> {
    const access = await groupService.requireActiveAccess(
      rawGroupId,
      actor.userId,
      { allowDeleted: true },
    );
    const [bundle, contactLookup] = await Promise.all([
      groupRepository.findGroupLedgerBundle(access.group._id),
      userContactRepository.findLookupForOwner(actor.userId),
    ]);

    const membersById = new Map(
      bundle.members.map((m) => [
        m._id.toHexString(),
        {
          ...m,
          displayNameSnapshot:
            (!m.userId || !m.userId.equals(actor.userId)
              ? contactLookup.resolve(m)
              : null) ?? m.displayNameSnapshot,
        },
      ]),
    );
    const sortedExpenses = [...bundle.expenses].sort(
      (a, b) =>
        b.expenseDate.localeCompare(a.expenseDate) ||
        b._id.toHexString().localeCompare(a._id.toHexString()),
    );
    const sortedSettlements = bundle.settlements
      .filter(isSettlementCompleted)
      .sort(
        (a, b) =>
          b.settledOn.localeCompare(a.settledOn) ||
          b._id.toHexString().localeCompare(a._id.toHexString()),
      );

    const categoriesById = await categoryRepository.findByIds(
      sortedExpenses.map((e) => e.categoryId),
    );
    const csv = buildGroupCsv({
      expenses: sortedExpenses,
      settlements: sortedSettlements,
      membersById,
      categoriesById,
    });
    const slug = sanitizeDownloadSlug(access.group.name, "group");
    return {
      filename: `hisaab-${slug}-export.csv`,
      csv,
    };
  },

  async exportAccountJson(actor: AuthenticatedActor): Promise<{
    filename: string;
    payload: {
      exportedAt: string;
      user: {
        id: string;
        name: string;
        email: string;
        timezone: string;
        currency: string;
      };
      customCategories: ReturnType<typeof toCategoryDto>[];
      personalTransactions: ReturnType<typeof toPersonalTransactionDto>[];
      groups: Awaited<ReturnType<typeof groupService.listGroups>>;
    };
  }> {
    const [visibleCategories, transactions, groups] = await Promise.all([
      categoryRepository.listVisibleForUser(actor.userId, {
        includeArchived: true,
      }),
      personalTransactionRepository.listAllActive({ userId: actor.userId }),
      groupService.listGroups(actor, {}),
    ]);
    const categoriesById = toCategoryMap(visibleCategories);

    return {
      filename: "hisaab-account-export.json",
      payload: {
        exportedAt: new Date().toISOString(),
        user: {
          id: actor.user._id.toHexString(),
          name: actor.user.name,
          email: actor.user.email,
          timezone: actor.user.timezone,
          currency: actor.user.currency,
        },
        customCategories: visibleCategories
          .filter((c) => c.userId !== null)
          .map(toCategoryDto),
        personalTransactions: transactions.map((tx) =>
          toPersonalTransactionDto(
            tx,
            categoriesById.get(tx.categoryId.toHexString()) ?? null,
          ),
        ),
        groups,
      },
    };
  },
};
