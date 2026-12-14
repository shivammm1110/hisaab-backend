import { describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";
import {
  buildGroupCsv,
  buildPersonalCsv,
  escapeCsvCell,
  sanitizeDownloadSlug,
} from "@/domain/csv";
import { formatDecimalInr } from "@/domain/money";
import {
  computeDashboardGroupContribution,
  computeGroupReportMetrics,
  computePersonalReportMetrics,
} from "@/domain/report";
import { lastNYearMonths } from "@/lib/dates";
import {
  CategoryDoc,
  ExpenseDoc,
  GroupMemberDoc,
  PersonalTransactionDoc,
  SettlementDoc,
} from "@/server/db/collections";
import {
  dashboardQuerySchema,
  reportPeriodQuerySchema,
} from "@/validation/report";

describe("Module M8: Report metrics, CSV escaping & validation", () => {
  it("neutralizes CSV formula injection and formats decimal INR cleanly", () => {
    expect(escapeCsvCell("=CMD('calc')")).toBe("'=CMD('calc')");
    expect(escapeCsvCell("+1+1")).toBe("'+1+1");
    expect(escapeCsvCell("-100")).toBe("'-100");
    expect(escapeCsvCell("@SUM(1,2)")).toBe("\"'@SUM(1,2)\"");
    expect(escapeCsvCell("\t=1")).toBe("'\t=1");
    expect(escapeCsvCell('Hello, "World"')).toBe('"Hello, ""World"""');
    expect(sanitizeDownloadSlug("Goa Trip 2026!!")).toBe("goa-trip-2026");

    expect(formatDecimalInr(123450)).toBe("1234.50");
    expect(formatDecimalInr(5)).toBe("0.05");
  });

  it("computes chronological year-months, personal report metrics & group report metrics", () => {
    expect(lastNYearMonths("2026-02", 6)).toEqual([
      "2025-09",
      "2025-10",
      "2025-11",
      "2025-12",
      "2026-01",
      "2026-02",
    ]);

    const foodId = new ObjectId();
    const travelId = new ObjectId();
    const salaryId = new ObjectId();
    const userId = new ObjectId();

    const cats = new Map<string, CategoryDoc>([
      [
        foodId.toHexString(),
        {
          _id: foodId,
          userId: null,
          kind: "expense",
          name: "Food",
          icon: "utensils",
          color: "#6741C8",
          sortOrder: 1,
          createdAt: new Date(),
        },
      ],
      [
        travelId.toHexString(),
        {
          _id: travelId,
          userId: null,
          kind: "expense",
          name: "Travel",
          icon: "plane",
          color: "#2563EB",
          sortOrder: 2,
          createdAt: new Date(),
        },
      ],
      [
        salaryId.toHexString(),
        {
          _id: salaryId,
          userId: null,
          kind: "income",
          name: "Salary",
          icon: "wallet",
          color: "#16A34A",
          sortOrder: 3,
          createdAt: new Date(),
        },
      ],
    ]);

    const txns: PersonalTransactionDoc[] = [
      {
        _id: new ObjectId(),
        userId,
        kind: "income",
        amountPaise: 500000,
        categoryId: salaryId,
        txnDate: "2026-12-01",
        note: "Payday",
        idempotencyKey: "1",
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      },
      {
        _id: new ObjectId(),
        userId,
        kind: "expense",
        amountPaise: 30000,
        categoryId: travelId,
        txnDate: "2026-12-05",
        note: "Cab",
        idempotencyKey: "2",
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      },
      {
        _id: new ObjectId(),
        userId,
        kind: "expense",
        amountPaise: 70000,
        categoryId: foodId,
        txnDate: "2026-12-03",
        note: "Dinner, friends",
        idempotencyKey: "3",
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      },
      {
        _id: new ObjectId(),
        userId,
        kind: "expense",
        amountPaise: 99999,
        categoryId: foodId,
        txnDate: "2026-12-04",
        note: "Deleted",
        idempotencyKey: "4",
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: new Date(),
      },
    ];

    const personalMetrics = computePersonalReportMetrics({
      transactions: txns,
      categoriesById: cats,
    });
    expect(personalMetrics.count).toBe(3);
    expect(personalMetrics.totalIncomePaise).toBe(500000);
    expect(personalMetrics.totalExpensePaise).toBe(100000);
    expect(personalMetrics.netPaise).toBe(400000);
    expect(personalMetrics.categorySlices.map((s) => s.name)).toEqual([
      "Food",
      "Travel",
    ]);
    expect(personalMetrics.categorySlices[0]!.percentage).toBeCloseTo(70);
    expect(personalMetrics.dailySeries.map((d) => d.dateYmd)).toEqual([
      "2026-12-01",
      "2026-12-03",
      "2026-12-05",
    ]);

    const csv = buildPersonalCsv({
      transactions: txns.filter((t) => !t.deletedAt),
      categoriesById: cats,
    });
    expect(csv).toContain("Date,Kind,Category,Amount (INR),Amount (Paise),Note");
    expect(csv).toContain('"Dinner, friends"');
    expect(csv).not.toContain("Deleted");

    const m1: GroupMemberDoc = {
      _id: new ObjectId(),
      groupId: new ObjectId(),
      userId,
      placeholderName: null,
      displayNameSnapshot: "Aarav",
      role: "owner",
      status: "active",
      joinedAt: new Date(),
    };
    const m2: GroupMemberDoc = {
      _id: new ObjectId(),
      groupId: m1.groupId,
      userId: null,
      placeholderName: "=Evil",
      displayNameSnapshot: "=Evil",
      role: "member",
      status: "active",
      joinedAt: new Date(),
    };
    const exps: ExpenseDoc[] = [
      {
        _id: new ObjectId(),
        groupId: m1.groupId,
        title: "=HYPERLINK()",
        totalPaise: 25000,
        splitType: "equal",
        categoryId: foodId,
        expenseDate: "2026-12-10",
        note: "Test",
        createdById: m1._id,
        version: 1,
        idempotencyKey: "e1",
        payers: [{ memberId: m1._id, paidPaise: 25000 }],
        splits: [
          { memberId: m1._id, owedPaise: 12500 },
          { memberId: m2._id, owedPaise: 12500 },
        ],
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      },
    ];
    const stls: SettlementDoc[] = [
      {
        _id: new ObjectId(),
        groupId: m1.groupId,
        fromMemberId: m2._id,
        toMemberId: m1._id,
        amountPaise: 12500,
        note: "+Paid",
        settledOn: "2026-12-11",
        createdById: m1._id,
        idempotencyKey: "s1",
        createdAt: new Date(),
        deletedAt: null,
      },
    ];

    const grpMetrics = computeGroupReportMetrics({
      expenses: exps,
      categoriesById: cats,
    });
    expect(grpMetrics.totalSpentPaise).toBe(25000);
    expect(grpMetrics.expenseCount).toBe(1);

    const membersById = new Map([
      [m1._id.toHexString(), m1],
      [m2._id.toHexString(), m2],
    ]);
    const grpCsv = buildGroupCsv({
      expenses: exps,
      settlements: stls,
      membersById,
      categoriesById: cats,
    });
    expect(grpCsv).toContain("'=HYPERLINK()");
    expect(grpCsv).toContain("'=Evil -> Aarav");
    expect(grpCsv).toContain("'+Paid");
  });

  it("validates strict M8 query schemas", () => {
    expect(dashboardQuerySchema.parse({ month: "2026-12" })).toEqual({
      month: "2026-12",
    });
    expect(
      dashboardQuerySchema.safeParse({ month: "2026-13" }).success,
    ).toBe(false);

    expect(
      reportPeriodQuerySchema.safeParse({
        month: "2026-12",
        startDate: "2026-12-01",
      }).success,
    ).toBe(false);
    expect(
      reportPeriodQuerySchema.safeParse({
        startDate: "2026-12-20",
        endDate: "2026-12-10",
      }).success,
    ).toBe(false);
    expect(
      reportPeriodQuerySchema.safeParse({
        startDate: "2026-12-01",
        endDate: "2026-12-31",
      }).success,
    ).toBe(true);
  });

  it("computes dashboard group income and expenses: excludes pending/rejected settlements and outgoing repayments", () => {
    const foodId = new ObjectId();
    const groupId = new ObjectId();
    const memberBId = new ObjectId();
    const memberAId = new ObjectId();

    // Person B paid ₹2,000 for group expense split with A (A owes B ₹1,000)
    const exp: ExpenseDoc = {
      _id: new ObjectId(),
      groupId,
      title: "Group Hotel",
      totalPaise: 200000,
      splitType: "equal",
      categoryId: foodId,
      expenseDate: "2026-12-10",
      note: "",
      createdById: memberBId,
      version: 1,
      idempotencyKey: "dash-exp-1",
      payers: [{ memberId: memberBId, paidPaise: 200000 }],
      splits: [
        { memberId: memberBId, owedPaise: 100000 },
        { memberId: memberAId, owedPaise: 100000 },
      ],
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
    };

    const pendingStl: SettlementDoc = {
      _id: new ObjectId(),
      groupId,
      fromMemberId: memberAId,
      toMemberId: memberBId,
      amountPaise: 100000,
      note: "pending",
      settledOn: "2026-12-11",
      status: "pending",
      createdById: memberBId,
      idempotencyKey: "dash-s-p",
      createdAt: new Date(),
      deletedAt: null,
    };
    const rejectedStl: SettlementDoc = {
      ...pendingStl,
      _id: new ObjectId(),
      status: "rejected",
      idempotencyKey: "dash-s-r",
    };
    const completedStl: SettlementDoc = {
      ...pendingStl,
      _id: new ObjectId(),
      status: "completed",
      idempotencyKey: "dash-s-c",
    };

    // Pending/rejected only -> Person B has expense ₹2,000, income ₹0
    const bPending = computeDashboardGroupContribution({
      month: "2026-12",
      userMemberIds: new Set([memberBId.toHexString()]),
      groupExpenses: [exp],
      settlements: [pendingStl, rejectedStl],
    });
    expect(bPending.monthGroupIncomePaise).toBe(0);
    expect(bPending.monthGroupExpensePaise).toBe(200000);

    // Completed settlement confirmed -> Person B gets +₹1,000 income; expense stays ₹2,000
    const bConfirmed = computeDashboardGroupContribution({
      month: "2026-12",
      userMemberIds: new Set([memberBId.toHexString()]),
      groupExpenses: [exp],
      settlements: [rejectedStl, completedStl],
    });
    expect(bConfirmed.monthGroupIncomePaise).toBe(100000);
    expect(bConfirmed.monthGroupExpensePaise).toBe(200000);

    // Person A paid ₹0 directly and settled ₹1,000 -> income ₹0, expense ₹0 (no new expense added)
    const aConfirmed = computeDashboardGroupContribution({
      month: "2026-12",
      userMemberIds: new Set([memberAId.toHexString()]),
      groupExpenses: [exp],
      settlements: [rejectedStl, completedStl],
    });
    expect(aConfirmed.monthGroupIncomePaise).toBe(0);
    expect(aConfirmed.monthGroupExpensePaise).toBe(0);
  });
});
