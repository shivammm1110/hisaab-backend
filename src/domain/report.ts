import { isSettlementCompleted } from "@/domain/balance";
import {
  CategoryDoc,
  ExpenseDoc,
  PersonalTransactionDoc,
  SettlementDoc,
} from "@/server/db/collections";

export interface CategorySpendSliceDto {
  categoryId: string;
  name: string;
  icon: string;
  color: string;
  amountPaise: number;
  percentage: number;
}

export interface DailySpendPointDto {
  dateYmd: string;
  expensePaise: number;
  incomePaise: number;
}

export interface MonthlySummaryPointDto {
  month: string;
  incomePaise: number;
  expensePaise: number;
  netPaise: number;
}

export function buildCategorySlicesFromTotals(params: {
  totalsByCategory: ReadonlyMap<string, number>;
  categoriesById: ReadonlyMap<string, CategoryDoc>;
  totalExpensePaise: number;
}): CategorySpendSliceDto[] {
  const slices: CategorySpendSliceDto[] = [];

  for (const [categoryId, amountPaise] of params.totalsByCategory.entries()) {
    const cat = params.categoriesById.get(categoryId);
    const percentage =
      params.totalExpensePaise === 0
        ? 0
        : (amountPaise * 100.0) / params.totalExpensePaise;
    slices.push({
      categoryId,
      name: cat?.name ?? "Other",
      icon: cat?.icon ?? "circle-dot",
      color: cat?.color ?? "#64748B",
      amountPaise,
      percentage,
    });
  }

  slices.sort(
    (a, b) =>
      b.amountPaise - a.amountPaise || a.name.localeCompare(b.name),
  );
  return slices;
}

export function computePersonalReportMetrics(params: {
  transactions: readonly PersonalTransactionDoc[];
  categoriesById: ReadonlyMap<string, CategoryDoc>;
}): {
  count: number;
  totalIncomePaise: number;
  totalExpensePaise: number;
  netPaise: number;
  categorySlices: CategorySpendSliceDto[];
  dailySeries: DailySpendPointDto[];
} {
  let totalIncomePaise = 0;
  let totalExpensePaise = 0;
  const catTotals = new Map<string, number>();
  const byDay = new Map<string, { exp: number; inc: number }>();

  for (const tx of params.transactions) {
    if (tx.deletedAt) continue;
    const dayEntry = byDay.get(tx.txnDate) ?? { exp: 0, inc: 0 };

    if (tx.kind === "income") {
      totalIncomePaise += tx.amountPaise;
      dayEntry.inc += tx.amountPaise;
    } else {
      totalExpensePaise += tx.amountPaise;
      dayEntry.exp += tx.amountPaise;
      const catHex = tx.categoryId.toHexString();
      catTotals.set(catHex, (catTotals.get(catHex) ?? 0) + tx.amountPaise);
    }

    byDay.set(tx.txnDate, dayEntry);
  }

  const dailySeries = Array.from(byDay.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([dateYmd, totals]) => ({
      dateYmd,
      expensePaise: totals.exp,
      incomePaise: totals.inc,
    }));

  return {
    count: params.transactions.filter((t) => !t.deletedAt).length,
    totalIncomePaise,
    totalExpensePaise,
    netPaise: totalIncomePaise - totalExpensePaise,
    categorySlices: buildCategorySlicesFromTotals({
      totalsByCategory: catTotals,
      categoriesById: params.categoriesById,
      totalExpensePaise,
    }),
    dailySeries,
  };
}

export function computeGroupReportMetrics(params: {
  expenses: readonly ExpenseDoc[];
  categoriesById: ReadonlyMap<string, CategoryDoc>;
}): {
  expenseCount: number;
  totalSpentPaise: number;
  categorySlices: CategorySpendSliceDto[];
  dailySeries: DailySpendPointDto[];
} {
  let totalSpentPaise = 0;
  let expenseCount = 0;
  const catTotals = new Map<string, number>();
  const byDay = new Map<string, number>();

  for (const exp of params.expenses) {
    if (exp.deletedAt) continue;
    expenseCount += 1;
    totalSpentPaise += exp.totalPaise;

    const catHex = exp.categoryId.toHexString();
    catTotals.set(catHex, (catTotals.get(catHex) ?? 0) + exp.totalPaise);
    byDay.set(exp.expenseDate, (byDay.get(exp.expenseDate) ?? 0) + exp.totalPaise);
  }

  const dailySeries = Array.from(byDay.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([dateYmd, expensePaise]) => ({
      dateYmd,
      expensePaise,
      incomePaise: 0,
    }));

  return {
    expenseCount,
    totalSpentPaise,
    categorySlices: buildCategorySlicesFromTotals({
      totalsByCategory: catTotals,
      categoriesById: params.categoriesById,
      totalExpensePaise: totalSpentPaise,
    }),
    dailySeries,
  };
}

/**
 * Computes the user's income and expense contributions from group activity:
 * - Confirmed ("completed") incoming group settlements add to Income.
 * - Actual paid amounts (payers[].paidPaise) on non-deleted group expenses add
 *   to Expenses once per expense; outgoing settlements are NOT counted as new
 *   expenses, and pending/rejected settlements are excluded everywhere.
 */
export function computeDashboardGroupContribution(params: {
  month: string;
  userMemberIds: ReadonlySet<string>;
  groupExpenses: readonly ExpenseDoc[];
  settlements: readonly SettlementDoc[];
}): {
  monthGroupIncomePaise: number;
  monthGroupExpensePaise: number;
  monthCategoryExpenseTotals: Map<string, number>;
  monthlyTotals: Map<string, { incomePaise: number; expensePaise: number }>;
} {
  let monthGroupIncomePaise = 0;
  let monthGroupExpensePaise = 0;
  const monthCategoryExpenseTotals = new Map<string, number>();
  const monthlyTotals = new Map<
    string,
    { incomePaise: number; expensePaise: number }
  >();

  for (const exp of params.groupExpenses) {
    if (exp.deletedAt) continue;
    let userPaidPaise = 0;
    for (const payer of exp.payers) {
      if (params.userMemberIds.has(payer.memberId.toHexString())) {
        userPaidPaise += payer.paidPaise;
      }
    }
    if (userPaidPaise <= 0) continue;

    const ym = exp.expenseDate.slice(0, 7);
    const bucket = monthlyTotals.get(ym) ?? { incomePaise: 0, expensePaise: 0 };
    bucket.expensePaise += userPaidPaise;
    monthlyTotals.set(ym, bucket);

    if (ym === params.month) {
      monthGroupExpensePaise += userPaidPaise;
      const catHex = exp.categoryId.toHexString();
      monthCategoryExpenseTotals.set(
        catHex,
        (monthCategoryExpenseTotals.get(catHex) ?? 0) + userPaidPaise,
      );
    }
  }

  for (const st of params.settlements) {
    if (!isSettlementCompleted(st)) continue;
    if (!params.userMemberIds.has(st.toMemberId.toHexString())) continue;

    const ym = st.settledOn.slice(0, 7);
    const bucket = monthlyTotals.get(ym) ?? { incomePaise: 0, expensePaise: 0 };
    bucket.incomePaise += st.amountPaise;
    monthlyTotals.set(ym, bucket);

    if (ym === params.month) {
      monthGroupIncomePaise += st.amountPaise;
    }
  }

  return {
    monthGroupIncomePaise,
    monthGroupExpensePaise,
    monthCategoryExpenseTotals,
    monthlyTotals,
  };
}
